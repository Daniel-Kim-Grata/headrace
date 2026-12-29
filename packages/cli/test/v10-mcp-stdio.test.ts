import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { AdapterRegistry, MockProviderAdapter } from "@headrace/adapters";
import { HeadraceStore, createDemoPool } from "@headrace/core";
import { startGateway } from "@headrace/gateway";
import { afterEach, describe, expect, it } from "vitest";
import {
  LAUNCH_AGENT_FILENAME,
  MAX_STDIO_MESSAGE_BYTES,
  createStdioMcpBridge,
  generateLaunchAgentPlist,
  resolveLocalGatewayBridgeTarget,
  runCli,
  shouldAttachAdminHeader,
} from "../src/index.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "headrace-v10-mcp-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createMemoryPipes() {
  const input = new PassThrough();
  const output = new PassThrough();
  const errorOutput = new PassThrough();
  const outChunks: string[] = [];
  const errChunks: string[] = [];
  const waiters: Array<{ count: number; resolve: () => void }> = [];

  const getStdoutMessages = () =>
    outChunks
      .join("")
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);

  const checkWaiters = () => {
    const count = outChunks
      .join("")
      .split("\n")
      .filter((line) => line.trim().length > 0).length;
    for (let i = waiters.length - 1; i >= 0; i -= 1) {
      const w = waiters[i];
      if (w && count >= w.count) {
        waiters.splice(i, 1);
        w.resolve();
      }
    }
  };

  output.on("data", (chunk: Buffer | string) => {
    outChunks.push(Buffer.isBuffer(chunk) ? chunk.toString("utf8") : chunk);
    checkWaiters();
  });
  errorOutput.on("data", (chunk: Buffer | string) => {
    errChunks.push(Buffer.isBuffer(chunk) ? chunk.toString("utf8") : chunk);
  });

  const waitForMessageCount = (count: number): Promise<void> => {
    const current = outChunks
      .join("")
      .split("\n")
      .filter((line) => line.trim().length > 0).length;
    if (current >= count) return Promise.resolve();
    return new Promise<void>((resolve) => {
      waiters.push({ count, resolve });
    });
  };

  return {
    input,
    output,
    errorOutput,
    getStdout: () => outChunks.join(""),
    getStderr: () => errChunks.join(""),
    getStdoutMessages,
    waitForMessageCount,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("v1.0.0 MCP stdio target resolution & least-privilege security invariants", () => {
  it("auto-discovers loopback gateway URL from LaunchAgent plist and vault tokens without leaking secrets", () => {
    const tmpDir = makeTempDir();
    const home = path.join(tmpDir, "home");
    const plistDir = path.join(tmpDir, "LaunchAgents");
    fs.mkdirSync(path.join(home, "vault"), { recursive: true });
    fs.mkdirSync(plistDir, { recursive: true });

    const authTok = "a".repeat(64);
    const adminTok = "b".repeat(64);
    const authPath = path.join(home, "vault", "gateway-auth.token");
    const adminPath = path.join(home, "vault", "gateway-admin.token");
    fs.writeFileSync(authPath, `${authTok}\n`, { mode: 0o600 });
    fs.writeFileSync(adminPath, `${adminTok}\n`, { mode: 0o600 });

    const plistXml = generateLaunchAgentPlist({
      nodePath: process.execPath,
      binPath: "/opt/headrace/dist/bin.js",
      headraceHome: home,
      port: 7901,
      host: "127.0.0.1",
      probeIntervalSec: 300,
      logPath: path.join(home, "logs", "gateway.log"),
      authTokenFile: authPath,
      adminTokenFile: adminPath,
    });
    fs.writeFileSync(path.join(plistDir, LAUNCH_AGENT_FILENAME), plistXml, { mode: 0o644 });

    // Default: loads auth token from loopback plist/vault, NEVER loads admin token!
    const defaultTarget = resolveLocalGatewayBridgeTarget({
      headraceHome: home,
      plistDir,
      env: {},
    });
    expect(defaultTarget.url).toBe("http://127.0.0.1:7901");
    expect(defaultTarget.mcpUrl).toBe("http://127.0.0.1:7901/mcp");
    expect(defaultTarget.isLoopback).toBe(true);
    expect(defaultTarget.source).toBe("plist");
    expect(defaultTarget.authToken).toBe(authTok);
    expect(defaultTarget.adminToken).toBeUndefined();
    expect(defaultTarget.adminScope).toBe("none");

    // --allow-live-swarms loads admin token with live_swarms_only scope
    const liveSwarmTarget = resolveLocalGatewayBridgeTarget({
      headraceHome: home,
      plistDir,
      allowLiveSwarms: true,
      env: {},
    });
    expect(liveSwarmTarget.adminToken).toBe(adminTok);
    expect(liveSwarmTarget.adminScope).toBe("live_swarms_only");

    // --allow-admin sets full admin scope
    const adminTarget = resolveLocalGatewayBridgeTarget({
      headraceHome: home,
      plistDir,
      allowAdmin: true,
      env: {},
    });
    expect(adminTarget.adminToken).toBe(adminTok);
    expect(adminTarget.adminScope).toBe("all");

    // Legacy vault/gateway.token fallback when gateway-auth.token absent
    fs.unlinkSync(authPath);
    const legacyTok = "l".repeat(64);
    fs.writeFileSync(path.join(home, "vault", "gateway.token"), `${legacyTok}\n`, { mode: 0o600 });
    const legacyTarget = resolveLocalGatewayBridgeTarget({
      headraceHome: home,
      plistDir: path.join(tmpDir, "missing-plists"),
      env: {},
    });
    expect(legacyTarget.url).toBe("http://127.0.0.1:7842");
    expect(legacyTarget.source).toBe("default");
    expect(legacyTarget.authToken).toBe(legacyTok);

    // Refuses world-readable (0644) vault token files cleanly (does not load)
    fs.chmodSync(path.join(home, "vault", "gateway.token"), 0o644);
    const badPermsTarget = resolveLocalGatewayBridgeTarget({
      headraceHome: home,
      plistDir: path.join(tmpDir, "missing-plists"),
      env: {},
    });
    expect(badPermsTarget.authToken).toBeUndefined();
  });

  it("NEVER sends local vault tokens to non-loopback URLs and enforces scoped admin header rules", () => {
    const tmpDir = makeTempDir();
    const home = path.join(tmpDir, "home");
    fs.mkdirSync(path.join(home, "vault"), { recursive: true });
    const authPath = path.join(home, "vault", "gateway-auth.token");
    const adminPath = path.join(home, "vault", "gateway-admin.token");
    fs.writeFileSync(authPath, `${"x".repeat(64)}\n`, { mode: 0o600 });
    fs.writeFileSync(adminPath, `${"y".repeat(64)}\n`, { mode: 0o600 });

    // Non-loopback HTTPS without explicit token MUST NOT read local vault tokens
    const remoteTarget = resolveLocalGatewayBridgeTarget({
      gatewayUrl: "https://gateway.example.com",
      allowLiveSwarms: true,
      allowAdmin: true,
      headraceHome: home,
      env: {},
    });
    expect(remoteTarget.isLoopback).toBe(false);
    expect(remoteTarget.authToken).toBeUndefined();
    expect(remoteTarget.adminToken).toBeUndefined();

    // Non-loopback plaintext HTTP is rejected by validateUpstreamBaseUrl
    expect(() =>
      resolveLocalGatewayBridgeTarget({
        gatewayUrl: "http://gateway.example.com:7842",
        headraceHome: home,
        env: {},
      }),
    ).toThrow(/loopback|insecure/i);

    // Explicitly pointing --auth-token-file at local vault for non-loopback URL is refused
    expect(() =>
      resolveLocalGatewayBridgeTarget({
        gatewayUrl: "https://gateway.example.com",
        authTokenFile: authPath,
        headraceHome: home,
        env: {},
      }),
    ).toThrow(/non-loopback/i);

    // Symlink outside vault pointing into local vault MUST also be refused for non-loopback URLs
    const symlinkTokenPath = path.join(tmpDir, "outside-link.token");
    fs.symlinkSync(authPath, symlinkTokenPath);
    expect(() =>
      resolveLocalGatewayBridgeTarget({
        gatewayUrl: "https://gateway.example.com",
        authTokenFile: symlinkTokenPath,
        headraceHome: home,
        env: {},
      }),
    ).toThrow(/non-loopback/i);

    // Double-dot filename inside vault (e.g. `..hidden.token`) is STILL inside vault and MUST be refused for non-loopback URLs
    const doubleDotVaultToken = path.join(home, "vault", "..hidden.token");
    fs.writeFileSync(doubleDotVaultToken, `${"d".repeat(64)}\n`, { mode: 0o600 });
    expect(() =>
      resolveLocalGatewayBridgeTarget({
        gatewayUrl: "https://gateway.example.com",
        authTokenFile: doubleDotVaultToken,
        headraceHome: home,
        env: {},
      }),
    ).toThrow(/non-loopback/i);

    // Case-varied vault path on case-insensitive filesystems (macOS/Windows) MUST NOT bypass guard
    if (process.platform === "darwin" || process.platform === "win32") {
      const upperVaultAuth = path.join(home, "VAULT", "gateway-auth.token");
      const mixedVaultAdmin = path.join(home, "Vault", "Gateway-Admin.token");
      expect(() =>
        resolveLocalGatewayBridgeTarget({
          gatewayUrl: "https://gateway.example.com",
          authTokenFile: upperVaultAuth,
          headraceHome: home,
          env: {},
        }),
      ).toThrow(/non-loopback/i);
      expect(() =>
        resolveLocalGatewayBridgeTarget({
          gatewayUrl: "https://gateway.example.com",
          adminTokenFile: mixedVaultAdmin,
          headraceHome: home,
          env: {},
        }),
      ).toThrow(/non-loopback/i);
    }

    // Combining --allow-live-swarms with --admin-token-file or HEADRACE_ADMIN_TOKEN MUST keep live_swarms_only scope
    const scopedWithFile = resolveLocalGatewayBridgeTarget({
      headraceHome: home,
      allowLiveSwarms: true,
      adminTokenFile: adminPath,
      env: {},
    });
    expect(scopedWithFile.adminToken).toBe("y".repeat(64));
    expect(scopedWithFile.adminScope).toBe("live_swarms_only");

    const scopedWithEnv = resolveLocalGatewayBridgeTarget({
      headraceHome: home,
      allowLiveSwarms: true,
      env: { HEADRACE_ADMIN_TOKEN: "e".repeat(64) },
    });
    expect(scopedWithEnv.adminToken).toBe("e".repeat(64));
    expect(scopedWithEnv.adminScope).toBe("live_swarms_only");

    // Standalone --admin-token-file (without --allow-live-swarms) grants full admin scope
    const standaloneAdminFile = resolveLocalGatewayBridgeTarget({
      headraceHome: home,
      adminTokenFile: adminPath,
      env: {},
    });
    expect(standaloneAdminFile.adminScope).toBe("all");

    // Scoped admin header predicate checks
    expect(
      shouldAttachAdminHeader("live_swarms_only", {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
      }),
    ).toBe(false);
    expect(
      shouldAttachAdminHeader("live_swarms_only", {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "headrace_pool_status", arguments: {} },
      }),
    ).toBe(false);
    expect(
      shouldAttachAdminHeader("live_swarms_only", {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "headrace_swarm_start", arguments: { goal: "test", dryRun: true } },
      }),
    ).toBe(false);
    expect(
      shouldAttachAdminHeader("live_swarms_only", {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "headrace_swarm_start", arguments: { goal: "test", dryRun: false } },
      }),
    ).toBe(true);
    expect(
      shouldAttachAdminHeader("live_swarms_only", {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "headrace_swarm_start", arguments: { goal: "test" } },
      }),
    ).toBe(true);
    expect(
      shouldAttachAdminHeader("live_swarms_only", {
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: { name: "headrace_swarm_start", arguments: { goal: "test", dryRun: undefined } },
      }),
    ).toBe(true);
    // Fail-closed for missing/non-object arguments or non-boolean dryRun values
    expect(
      shouldAttachAdminHeader("live_swarms_only", {
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: { name: "headrace_swarm_start" },
      }),
    ).toBe(false);
    expect(
      shouldAttachAdminHeader("live_swarms_only", {
        jsonrpc: "2.0",
        id: 8,
        method: "tools/call",
        params: { name: "headrace_swarm_start", arguments: null },
      }),
    ).toBe(false);
    expect(
      shouldAttachAdminHeader("live_swarms_only", {
        jsonrpc: "2.0",
        id: 9,
        method: "tools/call",
        params: { name: "headrace_swarm_start", arguments: [] },
      }),
    ).toBe(false);
    expect(
      shouldAttachAdminHeader("live_swarms_only", {
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: { name: "headrace_swarm_start", arguments: "bad" },
      }),
    ).toBe(false);
    expect(
      shouldAttachAdminHeader("live_swarms_only", {
        jsonrpc: "2.0",
        id: 11,
        method: "tools/call",
        params: { name: "headrace_swarm_start", arguments: { goal: "test", dryRun: "true" } },
      }),
    ).toBe(false);
    expect(
      shouldAttachAdminHeader("live_swarms_only", {
        jsonrpc: "2.0",
        id: 12,
        method: "tools/call",
        params: { name: "headrace_swarm_start", arguments: { goal: "test", dryRun: 1 } },
      }),
    ).toBe(false);
  });
});

describe("v1.0.0 MCP stdio bridge: NDJSON framing, rotation retry, fail-closed auth, and direct fallback", () => {
  it("handles NDJSON chunking, parse errors, 2 MiB size cap, silent notifications, and direct-mode file-stamp refresh", async () => {
    const tmpDir = makeTempDir();
    const home = path.join(tmpDir, "home");
    const store = new HeadraceStore(home);
    store.initDirs();
    const initialPool = createDemoPool(Date.parse("2026-12-29T18:00:00.000Z"));
    store.savePool(initialPool.slice(0, 2));

    const target = resolveLocalGatewayBridgeTarget({ headraceHome: home, env: {} });
    const pipes = createMemoryPipes();
    const bridge = createStdioMcpBridge({
      mode: "direct",
      target,
      headraceHome: home,
      input: pipes.input,
      output: pipes.output,
      errorOutput: pipes.errorOutput,
      maxMessageBytes: MAX_STDIO_MESSAGE_BYTES,
      nowMs: () => Date.parse("2026-12-29T18:00:00.000Z"),
    });

    const running = bridge.start();

    // 1. Split JSON line across two chunks + notification (no id) + invalid JSON
    const initLine = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26" },
    });
    pipes.input.write(initLine.slice(0, 20));
    pipes.input.write(`${initLine.slice(20)}\r\n`);
    pipes.input.write("\n   \n"); // blank lines ignored
    pipes.input.write(
      `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`,
    );
    pipes.input.write("{not-valid-json\n");
    pipes.input.write(`${JSON.stringify([1, 2, 3])}\n`);

    // 2. Oversized message (> 2 MiB) returns -32600 without crashing stream
    const oversized = `{"jsonrpc":"2.0","id":99,"method":"ping","params":{"pad":"${"z".repeat(MAX_STDIO_MESSAGE_BYTES + 128)}"}}\n`;
    pipes.input.write(oversized);

    // 3. tools/list works right after oversized message
    pipes.input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`);

    // 4. First pool_status sees 2 accounts
    pipes.input.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "headrace_pool_status", arguments: {} },
      })}\n`,
    );

    // Wait deterministically until request #3's response arrives (6th output message) before updating pool.json
    await pipes.waitForMessageCount(6);
    store.savePool(initialPool); // now 5 accounts on disk!

    // 5. Trailing message without trailing newline processed cleanly on EOF, sees refreshed 5 accounts!
    pipes.input.end(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "headrace_pool_status", arguments: {} },
      }),
    );

    await running;

    const msgs = pipes.getStdoutMessages();
    // Expect exactly 6 responses (init, parse err, array err, oversized err, tools/list, pool_status #1, pool_status #2) -> 7 messages, ZERO for notification!
    expect(msgs).toHaveLength(7);
    expect(msgs[0]).toMatchObject({
      jsonrpc: "2.0",
      id: 1,
      result: { serverInfo: { name: "headrace" } },
    });
    expect(msgs[1]).toMatchObject({ jsonrpc: "2.0", id: null, error: { code: -32700 } });
    expect(msgs[2]).toMatchObject({ jsonrpc: "2.0", id: null, error: { code: -32600 } });
    expect(msgs[3]).toMatchObject({ jsonrpc: "2.0", id: null, error: { code: -32600 } });

    const toolsList = (msgs[4]?.result as { tools: Array<{ name: string }> }).tools;
    expect(toolsList.length).toBeGreaterThanOrEqual(21);

    const poolFirst = (msgs[5]?.result as { structuredContent: { accounts: unknown[] } })
      .structuredContent;
    const poolSecond = (msgs[6]?.result as { structuredContent: { accounts: unknown[] } })
      .structuredContent;
    expect(poolFirst.accounts).toHaveLength(2);
    expect(poolSecond.accounts).toHaveLength(5);

    const stats = bridge.getStats();
    expect(stats.oversizedErrors).toBe(1);
    expect(stats.parseErrors).toBe(2);
    expect(stats.directRequests).toBe(5);
  });

  it("retries once on HTTP 401 token rotation, fails closed on persistent 401/403 (never direct fallback), scopes --allow-live-swarms, and scrubs tokens", async () => {
    const tmpDir = makeTempDir();
    const home = path.join(tmpDir, "home");
    fs.mkdirSync(path.join(home, "vault"), { recursive: true });

    const tokenV1 = "1".repeat(64);
    const tokenV2 = "2".repeat(64);
    const adminTok = "9".repeat(64);
    const authPath = path.join(home, "vault", "gateway-auth.token");
    const adminPath = path.join(home, "vault", "gateway-admin.token");
    fs.writeFileSync(authPath, `${tokenV1}\n`, { mode: 0o600 });
    fs.writeFileSync(adminPath, `${adminTok}\n`, { mode: 0o600 });

    let activeServerToken = tokenV2; // Server already rotated to tokenV2!
    let force403 = false;
    const seenRequests: Array<{
      methodName?: string;
      toolName?: string;
      authHeader?: string;
      adminHeader?: string;
    }> = [];

    const server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => {
        body += String(chunk);
      });
      req.on("end", () => {
        const rpc = JSON.parse(body) as {
          id?: unknown;
          method?: string;
          params?: { name?: string };
        };
        seenRequests.push({
          methodName: rpc.method,
          toolName: rpc.params?.name,
          authHeader: req.headers.authorization,
          adminHeader:
            typeof req.headers["x-headrace-admin-token"] === "string"
              ? req.headers["x-headrace-admin-token"]
              : undefined,
        });

        if (force403) {
          res.writeHead(403, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              error: `Forbidden for token ${tokenV2} and admin ${adminTok}`,
            }),
          );
          return;
        }
        if (req.headers.authorization !== `Bearer ${activeServerToken}`) {
          // Simulate atomic token file rotation on disk before client retries!
          fs.writeFileSync(authPath, `${tokenV2}\n`, { mode: 0o600 });
          res.writeHead(401, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: `Unauthorized token ${tokenV1}` }));
          return;
        }
        if (!Object.hasOwn(rpc, "id")) {
          res.writeHead(202);
          res.end();
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: rpc.id,
            result: { ok: true, echoedTool: rpc.params?.name ?? rpc.method },
          }),
        );
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("expected tcp address");
    const gwUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const target = resolveLocalGatewayBridgeTarget({
        gatewayUrl: gwUrl,
        headraceHome: home,
        allowLiveSwarms: true,
        env: {},
      });
      const pipes = createMemoryPipes();
      const bridge = createStdioMcpBridge({
        mode: "auto",
        target,
        headraceHome: home,
        input: pipes.input,
        output: pipes.output,
        errorOutput: pipes.errorOutput,
      });
      const done = bridge.start();

      // 1. First call gets 401 with tokenV1, rotates to tokenV2, retries once and succeeds!
      pipes.input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" })}\n`);
      // 2. Notification returns 202 -> silent on stdout
      pipes.input.write(
        `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`,
      );
      // 3. Dry-run swarm start MUST NOT attach admin header under --allow-live-swarms
      pipes.input.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "headrace_swarm_start", arguments: { goal: "dry", dryRun: true } },
        })}\n`,
      );
      // 4. Live swarm start MUST attach admin header under --allow-live-swarms
      pipes.input.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "headrace_swarm_start", arguments: { goal: "live", dryRun: false } },
        })}\n`,
      );

      // Wait deterministically for responses to ids 1, 2, 3 (notification writes nothing)
      await pipes.waitForMessageCount(3);

      // 5. Persistent 401 (server rotated to unknown tokenV3) MUST FAIL CLOSED (zero direct fallback!)
      activeServerToken = "3".repeat(64);
      pipes.input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 4, method: "ping" })}\n`);
      await pipes.waitForMessageCount(4);

      // 6. HTTP 403 MUST FAIL CLOSED and scrub leaked tokens from stderr and stdout!
      force403 = true;
      pipes.input.end(`${JSON.stringify({ jsonrpc: "2.0", id: 5, method: "tools/list" })}\n`);

      await done;

      const msgs = pipes.getStdoutMessages();
      expect(msgs).toHaveLength(5);
      expect(msgs[0]).toMatchObject({ id: 1, result: { ok: true } });
      expect(msgs[1]).toMatchObject({ id: 2, result: { ok: true } });
      expect(msgs[2]).toMatchObject({ id: 3, result: { ok: true } });
      expect(msgs[3]).toMatchObject({ id: 4, error: { code: -32000 } });
      expect(msgs[4]).toMatchObject({ id: 5, error: { code: -32000 } });

      // Never fell back to direct mode on 401/403!
      expect(bridge.getStats().directRequests).toBe(0);
      expect(bridge.getStats().authRetries).toBeGreaterThanOrEqual(1);
      expect(bridge.getStats().authFailures).toBe(2);

      // Verify least-privilege admin header scoping on the wire!
      const pingReq = seenRequests.find(
        (r) => r.methodName === "ping" && r.authHeader === `Bearer ${tokenV2}`,
      );
      expect(pingReq?.adminHeader).toBeUndefined();
      const drySwarmReq = seenRequests.find(
        (r) => r.toolName === "headrace_swarm_start" && r.adminHeader === undefined,
      );
      expect(drySwarmReq).toBeDefined();
      const liveSwarmReq = seenRequests.find(
        (r) => r.toolName === "headrace_swarm_start" && r.adminHeader === adminTok,
      );
      expect(liveSwarmReq).toBeDefined();

      // Zero raw token leaks anywhere in stdout or stderr!
      const combinedOut = `${pipes.getStdout()}\n${pipes.getStderr()}`;
      expect(combinedOut).not.toContain(tokenV1);
      expect(combinedOut).not.toContain(tokenV2);
      expect(combinedOut).not.toContain(adminTok);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("falls back to direct in-process MCP on ECONNREFUSED in auto mode, errors cleanly in gateway mode, and bridges a live authenticated startGateway()", async () => {
    const tmpDir = makeTempDir();
    const home = path.join(tmpDir, "home");
    const store = new HeadraceStore(home);
    store.initDirs();
    const demoAccounts = createDemoPool(Date.parse("2026-12-29T18:00:00.000Z")).map((a) => ({
      ...a,
      adapterKind: "mock" as const,
    }));
    store.savePool(demoAccounts);

    const refusingFetch: typeof fetch = async () => {
      const err = new Error("fetch failed");
      (err as Error & { cause?: { code: string } }).cause = { code: "ECONNREFUSED" };
      throw err;
    };

    // 1. `auto` mode via `runCli(["mcp", ...])`: ECONNREFUSED falls back to direct mode
    const autoPipes = createMemoryPipes();
    autoPipes.input.end(`${JSON.stringify({ jsonrpc: "2.0", id: 10, method: "tools/list" })}\n`);
    const autoCode = await runCli(
      ["mcp", "--mode", "auto", "--gateway", "http://127.0.0.1:19999", "--home", home],
      { stdout: () => {}, stderr: () => {} },
      {
        mcpInput: autoPipes.input,
        mcpOutput: autoPipes.output,
        mcpError: autoPipes.errorOutput,
        fetch: refusingFetch,
        mcpEnv: {},
      },
    );
    expect(autoCode).toBe(0);
    const autoMsgs = autoPipes.getStdoutMessages();
    expect(autoMsgs).toHaveLength(1);
    expect((autoMsgs[0]?.result as { tools: unknown[] }).tools.length).toBeGreaterThanOrEqual(21);
    expect(autoPipes.getStderr()).toContain("falling back to direct");

    // 2. `gateway` mode: ECONNREFUSED returns -32000 instructing `headrace daemon start` (no crash)
    const gwOnlyPipes = createMemoryPipes();
    gwOnlyPipes.input.end(`${JSON.stringify({ jsonrpc: "2.0", id: 11, method: "tools/list" })}\n`);
    const gwOnlyCode = await runCli(
      ["mcp", "--mode", "gateway", "--gateway", "http://127.0.0.1:19999", "--home", home],
      { stdout: () => {}, stderr: () => {} },
      {
        mcpInput: gwOnlyPipes.input,
        mcpOutput: gwOnlyPipes.output,
        mcpError: gwOnlyPipes.errorOutput,
        fetch: refusingFetch,
        mcpEnv: {},
      },
    );
    expect(gwOnlyCode).toBe(0);
    const gwOnlyMsgs = gwOnlyPipes.getStdoutMessages();
    expect(gwOnlyMsgs).toHaveLength(1);
    expect(gwOnlyMsgs[0]).toMatchObject({ id: 11, error: { code: -32000 } });
    expect(String((gwOnlyMsgs[0]?.error as { message: string }).message)).toContain(
      "headrace daemon start",
    );

    // 3. Invalid flag combination `--standalone --mode gateway` fails fast
    const errs: string[] = [];
    const badCode = await runCli(["mcp", "--standalone", "--mode", "gateway", "--home", home], {
      stdout: () => {},
      stderr: (l) => errs.push(l),
    });
    expect(badCode).toBe(1);
    expect(errs.join("\n")).toContain("--standalone");

    // 4. End-to-end against real `startGateway()` with loopback vault auto-auth!
    const authToken = "m".repeat(48);
    const adminToken = "n".repeat(48);
    fs.mkdirSync(path.join(home, "vault"), { recursive: true });
    fs.writeFileSync(path.join(home, "vault", "gateway-auth.token"), `${authToken}\n`, {
      mode: 0o600,
    });
    fs.writeFileSync(path.join(home, "vault", "gateway-admin.token"), `${adminToken}\n`, {
      mode: 0o600,
    });

    const gw = await startGateway({
      host: "127.0.0.1",
      port: 0,
      headraceHome: home,
      authToken,
      adminToken,
      adapters: new AdapterRegistry([new MockProviderAdapter({ allowAll: true })]),
    });

    try {
      const livePipes = createMemoryPipes();
      livePipes.input.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 20,
          method: "initialize",
          params: { protocolVersion: "2025-03-26" },
        })}\n`,
      );
      livePipes.input.end(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 21,
          method: "tools/call",
          params: { name: "headrace_pool_status", arguments: {} },
        })}\n`,
      );

      const liveCode = await runCli(
        ["mcp", "--mode", "gateway", "--gateway", gw.url, "--home", home],
        { stdout: () => {}, stderr: () => {} },
        {
          mcpInput: livePipes.input,
          mcpOutput: livePipes.output,
          mcpError: livePipes.errorOutput,
          mcpEnv: {},
        },
      );
      expect(liveCode).toBe(0);
      const liveMsgs = livePipes.getStdoutMessages();
      expect(liveMsgs).toHaveLength(2);
      expect(liveMsgs[0]).toMatchObject({ id: 20, result: { serverInfo: { name: "headrace" } } });
      const poolContent = (liveMsgs[1]?.result as { structuredContent: { accounts: unknown[] } })
        .structuredContent;
      expect(poolContent.accounts).toHaveLength(5);
      expect(livePipes.getStdout()).not.toContain(authToken);
      expect(livePipes.getStderr()).not.toContain(authToken);
    } finally {
      await gw.close();
    }

    // 5. `headrace connect mcp-stdio` emits zero-token stdio config
    const connectOut: string[] = [];
    const connectCode = await runCli(["connect", "mcp-stdio", "--home", home], {
      stdout: (l) => connectOut.push(l),
      stderr: () => {},
    });
    expect(connectCode).toBe(0);
    expect(connectOut.join("\n")).toContain('"command": "headrace"');
    expect(connectOut.join("\n")).toContain('"args": [');
    expect(connectOut.join("\n")).toContain('"mcp"');
  });

  it("aborts in-flight gateway fetches on close()/abort without direct fallback or spurious partial-line parse errors", async () => {
    const tmpDir = makeTempDir();
    const home = path.join(tmpDir, "home");
    const store = new HeadraceStore(home);
    store.initDirs();
    store.savePool(createDemoPool(Date.parse("2026-12-29T18:00:00.000Z")));

    const target = resolveLocalGatewayBridgeTarget({
      gatewayUrl: "http://127.0.0.1:19998",
      headraceHome: home,
      env: {},
    });

    // 1. bridge.close() aborts hanging fetch immediately and drops partial stdin fragment cleanly
    let fetchStartedResolve: (() => void) | undefined;
    const fetchStarted = new Promise<void>((resolve) => {
      fetchStartedResolve = resolve;
    });
    let observedAbort = false;
    const hangingFetch: typeof fetch = (_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        fetchStartedResolve?.();
        const sig = init?.signal;
        const onAbort = () => {
          observedAbort = true;
          const err = new Error("The operation was aborted");
          err.name = "AbortError";
          reject(err);
        };
        if (sig?.aborted) {
          onAbort();
          return;
        }
        sig?.addEventListener("abort", onAbort, { once: true });
      });

    const pipes1 = createMemoryPipes();
    const bridge1 = createStdioMcpBridge({
      mode: "auto",
      target,
      headraceHome: home,
      input: pipes1.input,
      output: pipes1.output,
      errorOutput: pipes1.errorOutput,
      fetch: hangingFetch,
      requestTimeoutMs: 60_000,
    });
    const run1 = bridge1.start();
    pipes1.input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })}\n`);
    await fetchStarted;
    // Write truncated partial JSON without newline right before close()
    pipes1.input.write('{"jsonrpc":"2.0","id":2,"meth');

    const startedCloseAt = Date.now();
    await bridge1.close();
    await run1;
    expect(Date.now() - startedCloseAt).toBeLessThan(2_000);
    expect(observedAbort).toBe(true);
    expect(bridge1.getStats().directRequests).toBe(0);
    expect(bridge1.getStats().parseErrors).toBe(0);
    expect(pipes1.getStdoutMessages()).toHaveLength(0);

    // 2. External AbortSignal also aborts in-flight fetch and skips partial-line flush
    let fetch2StartedResolve: (() => void) | undefined;
    const fetch2Started = new Promise<void>((resolve) => {
      fetch2StartedResolve = resolve;
    });
    let observedAbort2 = false;
    const hangingFetch2: typeof fetch = (_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        fetch2StartedResolve?.();
        const sig = init?.signal;
        const onAbort = () => {
          observedAbort2 = true;
          const err = new Error("The operation was aborted");
          err.name = "AbortError";
          reject(err);
        };
        if (sig?.aborted) {
          onAbort();
          return;
        }
        sig?.addEventListener("abort", onAbort, { once: true });
      });

    const abortCtrl = new AbortController();
    const pipes2 = createMemoryPipes();
    const bridge2 = createStdioMcpBridge({
      mode: "auto",
      target,
      headraceHome: home,
      input: pipes2.input,
      output: pipes2.output,
      errorOutput: pipes2.errorOutput,
      fetch: hangingFetch2,
      signal: abortCtrl.signal,
      requestTimeoutMs: 60_000,
    });
    const run2 = bridge2.start();
    pipes2.input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "ping" })}\n`);
    await fetch2Started;
    pipes2.input.write('{"partial":true');
    abortCtrl.abort();
    await run2;
    expect(observedAbort2).toBe(true);
    expect(bridge2.getStats().directRequests).toBe(0);
    expect(bridge2.getStats().parseErrors).toBe(0);
    expect(pipes2.getStdoutMessages()).toHaveLength(0);
  });

  it("fails closed (never falls back to direct) when a 401 rotation retry hits a network error", async () => {
    const tmpDir = makeTempDir();
    const home = path.join(tmpDir, "home");
    const store = new HeadraceStore(home);
    store.initDirs();
    store.savePool(createDemoPool(Date.parse("2026-12-29T18:00:00.000Z")));
    fs.mkdirSync(path.join(home, "vault"), { recursive: true });

    const tokenV1 = "a".repeat(64);
    const tokenV2 = "b".repeat(64);
    const authPath = path.join(home, "vault", "gateway-auth.token");
    fs.writeFileSync(authPath, `${tokenV1}\n`, { mode: 0o600 });

    let callCount = 0;
    const flakyAuthFetch: typeof fetch = async () => {
      callCount += 1;
      if (callCount === 1) {
        fs.writeFileSync(authPath, `${tokenV2}\n`, { mode: 0o600 });
        return new Response(JSON.stringify({ error: "Unauthorized" }), {
          status: 401,
          headers: { "content-type": "application/json" },
        });
      }
      const err = new Error(`socket hang up for token ${tokenV2}`);
      (err as Error & { cause?: { code: string } }).cause = { code: "ECONNRESET" };
      throw err;
    };

    const target = resolveLocalGatewayBridgeTarget({
      gatewayUrl: "http://127.0.0.1:19997",
      headraceHome: home,
      env: {},
    });
    const pipes = createMemoryPipes();
    const bridge = createStdioMcpBridge({
      mode: "auto",
      target,
      headraceHome: home,
      input: pipes.input,
      output: pipes.output,
      errorOutput: pipes.errorOutput,
      fetch: flakyAuthFetch,
    });
    const running = bridge.start();
    pipes.input.end(`${JSON.stringify({ jsonrpc: "2.0", id: 55, method: "tools/list" })}\n`);
    await running;

    expect(callCount).toBe(2);
    expect(bridge.getStats().authRetries).toBe(1);
    expect(bridge.getStats().authFailures).toBe(1);
    expect(bridge.getStats().directRequests).toBe(0);

    const msgs = pipes.getStdoutMessages();
    expect(msgs).toHaveLength(1);
    expect(msgs[0]).toMatchObject({
      jsonrpc: "2.0",
      id: 55,
      error: { code: -32000 },
    });
    const combined = `${pipes.getStdout()}\n${pipes.getStderr()}`;
    expect(combined).toContain("401");
    expect(combined).not.toContain(tokenV1);
    expect(combined).not.toContain(tokenV2);
  });

  it("aborts slow gateway response body drains immediately on close() and enforces requestTimeoutMs across body reads", async () => {
    const tmpDir = makeTempDir();
    const home = path.join(tmpDir, "home");
    const store = new HeadraceStore(home);
    store.initDirs();
    store.savePool(createDemoPool(Date.parse("2026-12-29T18:00:00.000Z")));

    const target = resolveLocalGatewayBridgeTarget({
      gatewayUrl: "http://127.0.0.1:19996",
      headraceHome: home,
      env: {},
    });

    // 1. Slow/stalled body stream aborts immediately on bridge.close() without waiting for timeout
    let bodyReadingStartedResolve: (() => void) | undefined;
    const bodyReadingStarted = new Promise<void>((resolve) => {
      bodyReadingStartedResolve = resolve;
    });
    let streamCancelled = false;
    const slowBodyFetch: typeof fetch = async () => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"jsonrpc":"2.0",'));
        },
        pull() {
          bodyReadingStartedResolve?.();
          return new Promise<void>(() => {});
        },
        cancel() {
          streamCancelled = true;
        },
      });
      return new Response(body, {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const pipes1 = createMemoryPipes();
    const bridge1 = createStdioMcpBridge({
      mode: "auto",
      target,
      headraceHome: home,
      input: pipes1.input,
      output: pipes1.output,
      errorOutput: pipes1.errorOutput,
      fetch: slowBodyFetch,
      requestTimeoutMs: 60_000,
    });
    const run1 = bridge1.start();
    pipes1.input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 70, method: "tools/list" })}\n`);
    await bodyReadingStarted;

    const closeStart = Date.now();
    await bridge1.close();
    await run1;
    expect(Date.now() - closeStart).toBeLessThan(2_000);
    expect(streamCancelled).toBe(true);
    expect(bridge1.getStats().directRequests).toBe(0);
    expect(pipes1.getStdoutMessages()).toHaveLength(0);

    // 2. Request timeout fires during stalled body read and returns clean -32000 JSON-RPC error
    let timeoutStreamCancelled = false;
    const timeoutBodyFetch: typeof fetch = async () => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"jsonrpc":"2.0",'));
        },
        pull() {
          return new Promise<void>(() => {});
        },
        cancel() {
          timeoutStreamCancelled = true;
        },
      });
      return new Response(body, {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const pipes2 = createMemoryPipes();
    const bridge2 = createStdioMcpBridge({
      mode: "gateway",
      target,
      headraceHome: home,
      input: pipes2.input,
      output: pipes2.output,
      errorOutput: pipes2.errorOutput,
      fetch: timeoutBodyFetch,
      requestTimeoutMs: 80,
    });
    const run2 = bridge2.start();
    pipes2.input.end(`${JSON.stringify({ jsonrpc: "2.0", id: 71, method: "ping" })}\n`);
    await run2;

    expect(timeoutStreamCancelled).toBe(true);
    const msgs2 = pipes2.getStdoutMessages();
    expect(msgs2).toHaveLength(1);
    expect(msgs2[0]).toMatchObject({
      jsonrpc: "2.0",
      id: 71,
      error: { code: -32000 },
    });
  });
});
