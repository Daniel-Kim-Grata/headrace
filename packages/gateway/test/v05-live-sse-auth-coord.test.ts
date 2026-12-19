import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { AdapterRegistry, MockProviderAdapter, type ProviderAdapter } from "@headrace/adapters";
import { HeadraceStore, createDemoPool } from "@headrace/core";
import { afterEach, describe, expect, it } from "vitest";
import { startGateway } from "../src/index.js";

const NOW = Date.parse("2026-12-18T12:00:00.000Z");
const completionPaths = ["/v1/chat/completions", "/v1/messages"];
const tempDirs: string[] = [];

function makeTempHome(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("@headrace/gateway v0.5.0 persistent auth, trajectories, proactive probe, MCP, and live SSE", () => {
  it("persists auth failover state across gateway restarts and executes proactive refresh on POST /api/auth/probe", async () => {
    const home = makeTempHome("headrace-gw-v05-auth-");
    const pool1 = createDemoPool(NOW);
    const codex = pool1.find((a) => a.id === "codex-pro-2");
    if (!codex) throw new Error("expected codex-pro-2");
    codex.tokenIssuedAt = new Date(NOW - 50 * 60_000).toISOString();
    codex.tokenExpiresAt = new Date(NOW + 10 * 60_000).toISOString(); // > 70% elapsed

    let refreshedCount = 0;
    const gw1 = await startGateway({
      port: 0,
      headraceHome: home,
      accounts: pool1,
      adapters: new AdapterRegistry([new MockProviderAdapter()]),
      refreshAccountFn: async () => {
        refreshedCount += 1;
        return {
          refreshed: true,
          tokenIssuedAt: new Date(NOW).toISOString(),
          tokenExpiresAt: new Date(NOW + 3_600_000).toISOString(),
        };
      },
      nowMs: () => NOW,
    });

    try {
      // Trigger proactive refresh via POST /api/auth/probe
      const probeRes = await fetch(`${gw1.url}/api/auth/probe`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      });
      expect(probeRes.status).toBe(200);
      const probeJson = (await probeRes.json()) as {
        refreshed: number;
        diagnostics: Array<{ accountId: string; needsProactiveRefresh: boolean }>;
      };
      expect(probeJson.refreshed).toBe(1);
      expect(refreshedCount).toBe(1);
      expect(
        probeJson.diagnostics.find((d) => d.accountId === "codex-pro-2")?.needsProactiveRefresh,
      ).toBe(false);

      // Induce burst lockout on gemini-pro-1
      const gemini = gw1.accounts.find((a) => a.id === "gemini-pro-1");
      if (!gemini) throw new Error("expected gemini-pro-1");
      gw1.authBroker.recordError(
        gemini,
        {
          accountId: gemini.id,
          provider: gemini.provider,
          httpStatus: 429,
          message: "5h rate limit exceeded",
          retryAfterMs: 600_000,
        },
        NOW,
      );
    } finally {
      await gw1.close();
    }

    // Boot a brand-new gateway on the same headraceHome and verify persisted auth state hydrated
    const gw2 = await startGateway({
      port: 0,
      headraceHome: home,
      accounts: createDemoPool(NOW),
      adapters: new AdapterRegistry([new MockProviderAdapter()]),
      nowMs: () => NOW + 10_000,
    });
    try {
      const healthRes = await fetch(`${gw2.url}/api/auth/health`);
      expect(healthRes.status).toBe(200);
      const healthJson = (await healthRes.json()) as {
        persisted: boolean;
        diagnostics: Array<{ accountId: string; effectiveHealth: string }>;
      };
      expect(healthJson.persisted).toBe(true);
      expect(
        healthJson.diagnostics.find((d) => d.accountId === "gemini-pro-1")?.effectiveHealth,
      ).toBe("throttled_burst");

      const trajRes = await fetch(`${gw2.url}/api/routing/trajectories`);
      expect(trajRes.status).toBe(200);
      const trajJson = (await trajRes.json()) as { trajectories: Record<string, unknown> };
      expect(Object.keys(trajJson.trajectories)).toContain("codex-pro-2");
    } finally {
      await gw2.close();
    }
  });

  it("streams live Hive signals & lease updates over zero-token SSE (/v1/hive/events) and exposes MCP coordination tools", async () => {
    const home = makeTempHome("headrace-gw-v05-sse-");
    const gw = await startGateway({
      port: 0,
      headraceHome: home,
      accounts: createDemoPool(NOW),
      adapters: new AdapterRegistry([new MockProviderAdapter()]),
      nowMs: () => NOW,
    });

    try {
      // Open live SSE subscription for agent-codex on workspace "live-ws" (non-ZDR, non-quarantined)
      const receivedEvents: string[] = [];
      let sseReq: http.ClientRequest | null = null;

      await new Promise<void>((resolveReady, rejectReady) => {
        sseReq = http.get(
          `${gw.url}/v1/hive/events?workspaceId=live-ws&agentId=agent-codex&maxTrustTier=private`,
          (res) => {
            if (res.statusCode !== 200) {
              rejectReady(new Error(`Unexpected SSE status ${res.statusCode}`));
              return;
            }
            res.setEncoding("utf8");
            res.on("data", (chunk: string) => {
              receivedEvents.push(chunk);
              if (chunk.includes("event: hive_snapshot")) {
                resolveReady();
              }
            });
          },
        );
        sseReq.on("error", rejectReady);
      });

      // 1. Claim a lease via MCP -> subscriber should receive `hive_lease`
      const mcpClaim = await fetch(`${gw.url}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "headrace_hive_claim",
            arguments: {
              workspaceId: "live-ws",
              agentId: "agent-claude",
              scopePaths: ["packages/gateway/src/server.ts"],
              intent: "Add SSE coordination hub",
            },
          },
        }),
      });
      expect(mcpClaim.status).toBe(200);
      const claimBody = (await mcpClaim.json()) as {
        result: { structuredContent: { granted: boolean; lease: { leaseId: string } } };
      };
      expect(claimBody.result.structuredContent.granted).toBe(true);
      const leaseId = claimBody.result.structuredContent.lease.leaseId;

      // 2. Emit a quarantined sandbox signal (must NOT be delivered to non-quarantined SSE subscriber)
      const qSig = await fetch(`${gw.url}/v1/hive/signals`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          workspaceId: "live-ws",
          kind: "blocker",
          origin: "sandbox",
          fromAgentId: "untrusted-box",
          summary: "QUARANTINED_SECRET_PAYLOAD",
        }),
      });
      expect(qSig.status).toBe(201);

      // 3. Emit a trusted signal via MCP targeting agent-codex -> MUST arrive over SSE!
      const mcpSig = await fetch(`${gw.url}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "headrace_hive_signal",
            arguments: {
              workspaceId: "live-ws",
              kind: "contract_ready",
              fromAgentId: "agent-claude",
              toAgentId: "agent-codex",
              summary: "SSE endpoint ready for E2E verification",
            },
          },
        }),
      });
      expect(mcpSig.status).toBe(200);

      // Wait briefly for SSE flush
      await new Promise((r) => setTimeout(r, 120));
      const allSseText = receivedEvents.join("");
      expect(allSseText).toContain("event: hive_lease");
      expect(allSseText).toContain("event: hive_signal");
      expect(allSseText).toContain("SSE endpoint ready for E2E verification");
      expect(allSseText).not.toContain("QUARANTINED_SECRET_PAYLOAD");

      // 4. Poll & release via MCP + test trajectories tool
      const mcpPoll = await fetch(`${gw.url}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: {
            name: "headrace_hive_poll",
            arguments: { workspaceId: "live-ws", agentId: "agent-codex", sinceSeq: 0 },
          },
        }),
      });
      const pollJson = (await mcpPoll.json()) as {
        result: {
          structuredContent: { signals: Array<{ summary: string }>; activePeerLeases: unknown[] };
        };
      };
      expect(pollJson.result.structuredContent.signals).toHaveLength(1);
      expect(pollJson.result.structuredContent.activePeerLeases).toHaveLength(1);

      const mcpRel = await fetch(`${gw.url}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: {
            name: "headrace_hive_release",
            arguments: { workspaceId: "live-ws", leaseId, agentId: "agent-claude" },
          },
        }),
      });
      const relJson = (await mcpRel.json()) as {
        result: { structuredContent: { released: boolean } };
      };
      expect(relJson.result.structuredContent.released).toBe(true);

      const mcpTraj = await fetch(`${gw.url}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 5,
          method: "tools/call",
          params: { name: "headrace_routing_trajectories", arguments: {} },
        }),
      });
      expect(mcpTraj.status).toBe(200);

      (sseReq as http.ClientRequest | null)?.destroy();
    } finally {
      await gw.close();
    }
  });

  it("enforces trust-tier/ZDR filtering on summarize, SSE lease broadcasts, Last-Event-ID catch-up, and persists failed refreshes", async () => {
    const home = makeTempHome("headrace-gw-v05-r1-");
    const pool = createDemoPool(NOW);
    const failingAcc = pool[0];
    if (!failingAcc) throw new Error("Expected demo account");
    failingAcc.tokenIssuedAt = new Date(NOW - 55 * 60_000).toISOString();
    failingAcc.tokenExpiresAt = new Date(NOW + 5 * 60_000).toISOString();

    const gw = await startGateway({
      host: "127.0.0.1",
      port: 0,
      headraceHome: home,
      accounts: pool,
      adapters: new AdapterRegistry([new MockProviderAdapter()]),
      refreshAccountFn: async () => ({ refreshed: false, errorMessage: "Revoked refresh token" }),
      nowMs: () => NOW,
    });

    try {
      // 1. Failed proactive refresh transitions to auth_expired and persists cleanly
      const probeRes = await gw.probePoolNow();
      expect(probeRes.refreshed).toBe(0);
      expect(failingAcc.health).toBe("auth_expired");
      await gw.persistAuthStateNow();
      const savedAuth = new HeadraceStore(home).loadAuthState();
      expect(savedAuth?.accounts[failingAcc.id]?.health).toBe("auth_expired");

      // 2. Regulated contradictions must NOT leak in public /v1/hive/memory/query or /v1/hive/blackboard summary
      await gw.hiveStore.post(
        {
          workspaceId: "privacy-ws",
          kind: "interface_contract",
          title: "PHI Rule A",
          summary: "Always require HIPAA audit logging for patient records.",
          relatedFiles: ["src/hipaa.ts"],
          trustTier: "regulated",
          verificationStatus: "verified",
          provenance: { origin: "human" },
        },
        NOW,
      );
      await gw.hiveStore.post(
        {
          workspaceId: "privacy-ws",
          kind: "interface_contract",
          title: "PHI Rule B",
          summary: "Never require HIPAA audit logging for patient records.",
          relatedFiles: ["src/hipaa.ts"],
          trustTier: "regulated",
          verificationStatus: "verified",
          provenance: { origin: "human" },
        },
        NOW + 100,
      );

      const pubQuery = await fetch(`${gw.url}/v1/hive/memory/query`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ workspaceId: "privacy-ws", maxTrustTier: "public" }),
      });
      const pubQueryJson = (await pubQuery.json()) as {
        summary: { potentialContradictionCount: number; contradictions?: unknown[] };
      };
      expect(pubQueryJson.summary.potentialContradictionCount).toBe(0);

      // 3. Emit 60 broadcast signals and verify SSE catches up ALL >50 signals and honors Last-Event-ID > sinceSeq=0
      for (let i = 1; i <= 60; i += 1) {
        await gw.coordStore.emitSignal(
          {
            workspaceId: "catchup-ws",
            kind: "contract_ready",
            fromAgentId: "agent-producer",
            summary: `Contract revision ${i}`,
          },
          NOW + i * 10,
        );
      }

      const catchUpText = await new Promise<string>((resolve, reject) => {
        const parsed = new URL(`${gw.url}/v1/hive/events?workspaceId=catchup-ws&sinceSeq=0`);
        let buf = "";
        const req = http.request(
          {
            hostname: parsed.hostname,
            port: parsed.port,
            path: `${parsed.pathname}${parsed.search}`,
            method: "GET",
            headers: { "last-event-id": "5" },
          },
          (res) => {
            res.setEncoding("utf8");
            res.on("data", (chunk: string) => {
              buf += chunk;
              if (buf.includes("event: hive_snapshot")) {
                req.destroy();
                resolve(buf);
              }
            });
          },
        );
        req.on("error", () => {
          if (buf.includes("event: hive_snapshot")) resolve(buf);
          else reject(new Error("SSE catch-up closed early"));
        });
        req.end();
      });

      expect(catchUpText).not.toContain("Contract revision 5\n");
      expect(catchUpText).not.toContain('"seq":5,');
      expect(catchUpText).toContain("Contract revision 6");
      expect(catchUpText).toContain("Contract revision 60");

      // 4. POST /api/auth/probe enforces Content-Type: application/json (415 on text/plain)
      const badCtProbe = await fetch(`${gw.url}/api/auth/probe`, {
        method: "POST",
        headers: { "content-type": "text/plain" },
        body: "not-json",
      });
      expect(badCtProbe.status).toBe(415);
    } finally {
      await gw.close();
    }
  });

  it("proactively self-heals or quarantines auth_expired vaults detected during zero-burn quota probes", async () => {
    const home1 = makeTempHome("headrace-gw-probe-heal-");
    const pool1 = createDemoPool(NOW);
    const acc1 = pool1[0];
    if (!acc1) throw new Error("Missing demo account");
    let signedIn = false;
    let probeCalls = 0;

    const fakeProbeAdapter: ProviderAdapter = {
      name: "fake-probe-heal",
      supports: (a) => a.id === acc1.id,
      complete: async () => ({
        ok: false,
        error: { accountId: acc1.id, provider: acc1.provider, message: "unused" },
      }),
      probeQuota: async () => {
        probeCalls += 1;
        if (!signedIn) {
          return {
            ok: false,
            error: "codex account authentication required to read rate limits",
          };
        }
        return {
          ok: true,
          quota: {
            capturedAt: new Date(NOW + 500).toISOString(),
            source: "cli_rpc",
            windows: [
              {
                kind: "burst_5h",
                remainingFraction: 0.91,
                windowDurationMs: 5 * 60 * 60 * 1000,
                resetsAt: new Date(NOW + 5 * 60 * 60 * 1000).toISOString(),
              },
            ],
          },
        };
      },
    };

    // Case A: With refreshAccountFn configured -> self-heals and re-probes quota in one tick!
    const gwHeal = await startGateway({
      headraceHome: home1,
      port: 0,
      accounts: [acc1],
      adapters: new AdapterRegistry([fakeProbeAdapter]),
      nowMs: () => NOW + 500,
      refreshAccountFn: async () => {
        signedIn = true;
        return { refreshed: true };
      },
    });
    try {
      const res = await fetch(`${gwHeal.url}/api/auth/probe`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { probed: number; refreshed: number };
      expect(body.refreshed).toBe(1);
      expect(body.probed).toBe(1);
      expect(probeCalls).toBe(2);
      expect(acc1.health).toBe("healthy");
      expect(acc1.quota.windows.find((w) => w.kind === "burst_5h")?.remainingFraction).toBe(0.91);
    } finally {
      await gwHeal.close();
    }

    // Case B: Without refreshAccountFn -> transitions to auth_expired once, persists, and does NOT
    // re-record or mutate stateUpdatedAtMs / lastHealthMessage on subsequent probes!
    const home2 = makeTempHome("headrace-gw-probe-expire-");
    const acc2 = createDemoPool(NOW)[0];
    if (!acc2) throw new Error("Missing second demo account");
    let expireClock = NOW + 1_000;
    let expireErrMsg = "codex account authentication required to read rate limits";
    const gwExpire = await startGateway({
      headraceHome: home2,
      port: 0,
      accounts: [acc2],
      adapters: new AdapterRegistry([
        {
          ...fakeProbeAdapter,
          supports: (a) => a.id === acc2.id,
          probeQuota: async () => ({ ok: false, error: expireErrMsg }),
        },
      ]),
      nowMs: () => expireClock,
    });
    try {
      const r1 = await fetch(`${gwExpire.url}/api/auth/probe`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      expect(r1.status).toBe(200);
      const b1 = (await r1.json()) as { transitions: string[] };
      expect(b1.transitions.some((t) => t.includes("-> auth_expired"))).toBe(true);
      expect(acc2.health).toBe("auth_expired");
      const msgAfterFirst = acc2.lastHealthMessage;
      // Flush debounced persistence via short wait before second probe
      await new Promise((resolve) => setTimeout(resolve, 350));
      const tsAfterFirst = new HeadraceStore(home2).loadAuthState()?.accounts[acc2.id]
        ?.stateUpdatedAtMs;
      expect(tsAfterFirst).toBe(NOW + 1_000);

      // Advance clock and change error message: already-auth_expired guard must skip recordError
      expireClock = NOW + 6_000;
      expireErrMsg = "Not logged in · Please run /login";
      const r2 = await fetch(`${gwExpire.url}/api/auth/probe`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      expect(r2.status).toBe(200);
      const b2 = (await r2.json()) as { transitions: string[] };
      expect(b2.transitions).toEqual([]);
      expect(acc2.lastHealthMessage).toBe(msgAfterFirst);
      await new Promise((resolve) => setTimeout(resolve, 350));
      expect(new HeadraceStore(home2).loadAuthState()?.accounts[acc2.id]?.stateUpdatedAtMs).toBe(
        tsAfterFirst,
      );
    } finally {
      await gwExpire.close();
    }
    const persisted = new HeadraceStore(home2).loadAuthState();
    expect(persisted?.accounts[acc2.id]?.health).toBe("auth_expired");

    // Case C: Self-heal refresh resolves { refreshed: true } yet retryProbe STILL returns auth_expired
    // AND even with expired tokenExpiresAt, tick 2 MUST NOT re-invoke refreshAccountFn or un-quarantine!
    const home3 = makeTempHome("headrace-gw-probe-retry-fail-");
    const acc3 = createDemoPool(NOW)[0];
    if (!acc3) throw new Error("Missing third demo account");
    acc3.tokenIssuedAt = new Date(NOW - 3_600_000).toISOString();
    acc3.tokenExpiresAt = new Date(NOW - 1_000).toISOString();
    let healCallsC = 0;
    let clockC = NOW + 2_000;
    const gwRetryFail = await startGateway({
      headraceHome: home3,
      port: 0,
      accounts: [acc3],
      adapters: new AdapterRegistry([
        {
          ...fakeProbeAdapter,
          supports: (a) => a.id === acc3.id,
          probeQuota: async () => ({
            ok: false,
            error: "codex account authentication required to read rate limits",
          }),
        },
      ]),
      nowMs: () => clockC,
      refreshAccountFn: async () => {
        healCallsC += 1;
        return { refreshed: true };
      },
    });
    try {
      // Exercise probePoolNow() directly (debounced persistence path) as well as /api/auth/probe
      const b1 = await gwRetryFail.probePoolNow();
      expect(b1.refreshed).toBe(1);
      expect(b1.transitions.some((t) => t.includes("-> auth_expired"))).toBe(true);
      expect(acc3.health).toBe("auth_expired");
      await new Promise((resolve) => setTimeout(resolve, 350));
      const tsC1 = new HeadraceStore(home3).loadAuthState()?.accounts[acc3.id]?.stateUpdatedAtMs;
      expect(tsC1).toBe(NOW + 2_000);

      // Tick 2 with expired tokenExpiresAt must NOT re-call refreshAccountFn or un-quarantine
      clockC = NOW + 8_000;
      const b2 = await gwRetryFail.probePoolNow();
      expect(b2.refreshed).toBe(0);
      expect(b2.transitions).toEqual([]);
      expect(healCallsC).toBe(1);
      expect(acc3.health).toBe("auth_expired");
      await new Promise((resolve) => setTimeout(resolve, 350));
      expect(new HeadraceStore(home3).loadAuthState()?.accounts[acc3.id]?.stateUpdatedAtMs).toBe(
        tsC1,
      );
    } finally {
      await gwRetryFail.close();
    }
    expect(new HeadraceStore(home3).loadAuthState()?.accounts[acc3.id]?.health).toBe(
      "auth_expired",
    );

    // Case C2: Reactive self-heal (tokenExpiresAt initially future) resolves { refreshed: true }
    // yet retryProbe STILL returns auth_expired -> must quarantine via retryProbe path AND stay
    // quarantined on tick 2 even after clock advances past tokenExpiresAt!
    const home3b = makeTempHome("headrace-gw-probe-selfheal-retry-fail-");
    const acc3b = createDemoPool(NOW)[0];
    if (!acc3b) throw new Error("Missing C2 demo account");
    acc3b.tokenIssuedAt = new Date(NOW).toISOString();
    acc3b.tokenExpiresAt = new Date(NOW + 3_600_000).toISOString();
    let healCallsC2 = 0;
    let probeCallsC2 = 0;
    let clockC2 = NOW + 2_000;
    const gwSelfHealRetryFail = await startGateway({
      headraceHome: home3b,
      port: 0,
      accounts: [acc3b],
      adapters: new AdapterRegistry([
        {
          ...fakeProbeAdapter,
          supports: (a) => a.id === acc3b.id,
          probeQuota: async () => {
            probeCallsC2 += 1;
            return {
              ok: false,
              error: "codex account authentication required to read rate limits",
            };
          },
        },
      ]),
      nowMs: () => clockC2,
      refreshAccountFn: async () => {
        healCallsC2 += 1;
        return { refreshed: true };
      },
    });
    try {
      const b1 = await gwSelfHealRetryFail.probePoolNow();
      expect(b1.refreshed).toBe(1);
      expect(probeCallsC2).toBe(2); // initial probe + post-heal retryProbe
      expect(b1.transitions.some((t) => t.includes("-> auth_expired"))).toBe(true);
      expect(acc3b.health).toBe("auth_expired");

      // Advance clock past tokenExpiresAt: tick 2 must NOT re-trigger proactive refresh or self-heal
      clockC2 = NOW + 7_200_000;
      const b2 = await gwSelfHealRetryFail.probePoolNow();
      expect(b2.refreshed).toBe(0);
      expect(b2.transitions).toEqual([]);
      expect(healCallsC2).toBe(1);
      expect(acc3b.health).toBe("auth_expired");
    } finally {
      await gwSelfHealRetryFail.close();
    }
    expect(new HeadraceStore(home3b).loadAuthState()?.accounts[acc3b.id]?.health).toBe(
      "auth_expired",
    );

    // Case D: Terminal proactive refresh failure with expired tokenExpiresAt transitions to
    // auth_expired once, skips probing the dead account, and does NOT re-call refreshAccountFn on tick 2
    const home4 = makeTempHome("headrace-gw-probe-term-fail-");
    const acc4 = createDemoPool(NOW)[0];
    if (!acc4) throw new Error("Missing fourth demo account");
    acc4.tokenIssuedAt = new Date(NOW - 3_600_000).toISOString();
    acc4.tokenExpiresAt = new Date(NOW - 1_000).toISOString();
    let healCallsD = 0;
    let probeCallsD = 0;
    let clockD = NOW + 3_000;
    const gwTermFail = await startGateway({
      headraceHome: home4,
      port: 0,
      accounts: [acc4],
      adapters: new AdapterRegistry([
        {
          ...fakeProbeAdapter,
          supports: (a) => a.id === acc4.id,
          probeQuota: async () => {
            probeCallsD += 1;
            return { ok: false, error: "Not logged in · Please run /login" };
          },
        },
      ]),
      nowMs: () => clockD,
      refreshAccountFn: async () => {
        healCallsD += 1;
        return { refreshed: false, errorMessage: "refresh token revoked" };
      },
    });
    try {
      const r1 = await fetch(`${gwTermFail.url}/api/auth/probe`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      expect(r1.status).toBe(200);
      const b1 = (await r1.json()) as { transitions: string[] };
      expect(b1.transitions.some((t) => t.includes("-> auth_expired"))).toBe(true);
      expect(acc4.health).toBe("auth_expired");
      expect(probeCallsD).toBe(0);
      const tsD1 = new HeadraceStore(home4).loadAuthState()?.accounts[acc4.id]?.stateUpdatedAtMs;
      expect(tsD1).toBe(NOW + 3_000);

      clockD = NOW + 9_000;
      const r2 = await fetch(`${gwTermFail.url}/api/auth/probe`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      expect(r2.status).toBe(200);
      const b2 = (await r2.json()) as { transitions: string[] };
      expect(b2.transitions).toEqual([]);
      expect(healCallsD).toBe(1);
      expect(acc4.health).toBe("auth_expired");
      expect(new HeadraceStore(home4).loadAuthState()?.accounts[acc4.id]?.stateUpdatedAtMs).toBe(
        tsD1,
      );
    } finally {
      await gwTermFail.close();
    }
    expect(new HeadraceStore(home4).loadAuthState()?.accounts[acc4.id]?.health).toBe(
      "auth_expired",
    );

    // Case E: Retryable lock contention on BOTH proactive refresh (refreshDeferred) and self-heal
    // must exercise both refreshAccountFn and probeQuota while keeping prior healthy state
    const home5 = makeTempHome("headrace-gw-probe-defer-");
    const acc5a = createDemoPool(NOW)[0];
    const acc5b = createDemoPool(NOW)[1];
    if (!acc5a || !acc5b) throw new Error("Missing fifth demo accounts");
    // acc5a has expired tokenExpiresAt -> proactive refresh triggers first and returns retryable: true
    acc5a.tokenIssuedAt = new Date(NOW - 3_600_000).toISOString();
    acc5a.tokenExpiresAt = new Date(NOW - 1_000).toISOString();
    // acc5b has no tokenExpiresAt -> self-heal triggers on probe auth_expired and returns retryable: true
    acc5b.tokenIssuedAt = undefined;
    acc5b.tokenExpiresAt = undefined;
    const refreshCalledFor: string[] = [];
    const probeCalledFor: string[] = [];
    const gwDefer = await startGateway({
      headraceHome: home5,
      port: 0,
      accounts: [acc5a, acc5b],
      adapters: new AdapterRegistry([
        {
          ...fakeProbeAdapter,
          supports: (a) => a.id === acc5a.id || a.id === acc5b.id,
          probeQuota: async (a) => {
            probeCalledFor.push(a.id);
            return {
              ok: false,
              error: "codex account authentication required to read rate limits",
            };
          },
        },
      ]),
      nowMs: () => NOW + 4_000,
      refreshAccountFn: async (a) => {
        refreshCalledFor.push(a.id);
        return {
          refreshed: false,
          retryable: true,
          errorMessage: "refresh lock busy",
        };
      },
    });
    try {
      const r = await fetch(`${gwDefer.url}/api/auth/probe`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      expect(r.status).toBe(200);
      const b = (await r.json()) as { transitions: string[] };
      expect(b.transitions).toEqual([]);
      expect(refreshCalledFor).toEqual([acc5a.id, acc5b.id]);
      expect(probeCalledFor).toEqual([acc5a.id, acc5b.id]);
      expect(acc5a.health).toBe("healthy");
      expect(acc5b.health).toBe("healthy");
    } finally {
      await gwDefer.close();
    }
  });

  it.each(completionPaths)("applies quota reservations through %s", async (endpoint) => {
    const home = makeTempHome("headrace-gw-v06-reservations-");
    const pool = createDemoPool(NOW);
    const accA = pool[0];
    const accB = pool[1];
    if (!accA || !accB) throw new Error("Missing demo accounts");
    const model = "gpt-5.3-codex";
    accA.models = [model];
    accB.models = [model];
    accA.maxConcurrency = 4;
    accB.maxConcurrency = 4;
    accA.minPacingMs = 0;
    accB.minPacingMs = 0;
    accA.quota = {
      capturedAt: new Date(NOW).toISOString(),
      source: "cli_rpc",
      windows: [
        {
          kind: "burst_5h",
          remainingFraction: 0.09,
          windowDurationMs: 5 * 3_600_000,
          resetsAt: new Date(NOW + 2 * 3_600_000).toISOString(),
        },
        {
          kind: "weekly",
          remainingFraction: 0.9,
          windowDurationMs: 7 * 86_400_000,
          resetsAt: new Date(NOW + 12 * 3_600_000).toISOString(),
        },
      ],
    };
    accB.quota = {
      capturedAt: new Date(NOW).toISOString(),
      source: "cli_rpc",
      windows: [
        {
          kind: "burst_5h",
          remainingFraction: 0.7,
          windowDurationMs: 5 * 3_600_000,
          resetsAt: new Date(NOW + 4 * 3_600_000).toISOString(),
        },
        {
          kind: "weekly",
          remainingFraction: 0.5,
          windowDurationMs: 7 * 86_400_000,
          resetsAt: new Date(NOW + 4 * 86_400_000).toISOString(),
        },
      ],
    };

    let releaseFirst!: () => void;
    const firstEntered = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let finishFirst!: () => void;
    const firstHold = new Promise<void>((resolve) => {
      finishFirst = resolve;
    });
    const probeCalledIds: string[] = [];

    const gatedAdapter: ProviderAdapter = {
      name: "gated-v06",
      supports: () => true,
      complete: async (account, req) => {
        if (req.messages[0]?.content === "turn 1") {
          releaseFirst();
          await firstHold;
        }
        return {
          ok: true,
          response: {
            id: `chatcmpl_${account.id}`,
            model: req.model,
            content: `handled by ${account.id}`,
            finishReason: "stop",
            usage: { promptTokens: 20, completionTokens: 10, totalTokens: 30 },
          },
        };
      },
      probeQuota: async (account) => {
        probeCalledIds.push(account.id);
        return { ok: true, quota: account.quota };
      },
    };

    const gw = await startGateway({
      host: "127.0.0.1",
      port: 0,
      headraceHome: home,
      accounts: [accA, accB],
      adapters: new AdapterRegistry([gatedAdapter]),
      nowMs: () => NOW,
    });

    try {
      const req1Promise = fetch(`${gw.url}${endpoint}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-headrace-preset": "drain_first",
          "x-headrace-weight": "medium",
        },
        body: JSON.stringify({
          model,
          max_tokens: 64,
          messages: [{ role: "user", content: "turn 1" }],
        }),
      });

      await Promise.race([
        firstEntered,
        req1Promise.then((response) => {
          throw new Error(`First completion returned ${response.status} before adapter dispatch`);
        }),
      ]);

      // While req1 is in flight on accA, /api/routing/reservations reports activeCount=1
      const resSnap = (await (await fetch(`${gw.url}/api/routing/reservations`)).json()) as {
        activeCount: number;
        reservations: Record<string, { activeCount: number }>;
      };
      expect(resSnap.activeCount).toBe(1);
      expect(resSnap.reservations[accA.id]?.activeCount).toBe(1);

      // MCP headrace_route_task and headrace_compose_goal MUST BOTH honor live in-flight reservations!
      const mcpRouteRes = (await (
        await fetch(`${gw.url}/mcp`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 10,
            method: "tools/call",
            params: {
              name: "headrace_route_task",
              arguments: {
                promptSummary: "Concurrent MCP check",
                taskClass: "backend_implementation",
                preset: "drain_first",
                weight: "medium",
              },
            },
          }),
        })
      ).json()) as { result: { structuredContent: { selected?: { accountId: string } } } };
      expect(mcpRouteRes.result.structuredContent.selected?.accountId).toBe(accB.id);

      const mcpComposeRes = (await (
        await fetch(`${gw.url}/mcp`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 11,
            method: "tools/call",
            params: {
              name: "headrace_compose_goal",
              arguments: {
                goal: "Ship backend fix",
                packId: "backend-cicd",
                preset: "drain_first",
              },
            },
          }),
        })
      ).json()) as {
        result: {
          structuredContent: {
            nodes: Array<{ routing: { selected?: { accountId: string } | null } }>;
          };
        };
      };
      expect(mcpComposeRes.result.structuredContent.nodes.length).toBeGreaterThan(0);
      expect(
        mcpComposeRes.result.structuredContent.nodes.some(
          (n) => n.routing.selected?.accountId === accA.id,
        ),
      ).toBe(false);
      expect(
        mcpComposeRes.result.structuredContent.nodes.some(
          (n) => n.routing.selected?.accountId === accB.id,
        ),
      ).toBe(true);

      // Concurrent req2 sees accA's 9% - 8% = 1% <= 2% hard floor and routes cleanly to accB!
      const req2 = await fetch(`${gw.url}${endpoint}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-headrace-preset": "drain_first",
          "x-headrace-weight": "medium",
        },
        body: JSON.stringify({
          model,
          max_tokens: 64,
          messages: [{ role: "user", content: "turn 2" }],
        }),
      });
      expect(req2.status).toBe(200);
      expect(req2.headers.get("x-headrace-account")).toBe(accB.id);

      finishFirst();
      const req1 = await req1Promise;
      expect(req1.status).toBe(200);
      expect(req1.headers.get("x-headrace-account")).toBe(accA.id);

      // Reservations cleared cleanly after both completions finish
      const afterSnap = (await (await fetch(`${gw.url}/api/routing/reservations`)).json()) as {
        activeCount: number;
      };
      expect(afterSnap.activeCount).toBe(0);

      // probePoolNow() skips probeQuota for accounts currently in auth_refreshing
      accA.health = "auth_refreshing";
      const probeRes = await gw.probePoolNow();
      expect(probeRes.probed).toBe(1);
      expect(probeCalledIds).toEqual([accB.id]);

      // Failover from accA to accB releases accA's reservation before executing on accB
      accA.health = "healthy";
      accA.quota.windows[0] = {
        kind: "burst_5h",
        remainingFraction: 0.9,
        windowDurationMs: 5 * 3_600_000,
        resetsAt: new Date(NOW + 2 * 3_600_000).toISOString(),
      };
      let reservationsBeforeFailover = -1;
      let reservationsDuringFailover: { first: number; replacement: number } | undefined;
      const failGw = await startGateway({
        host: "127.0.0.1",
        port: 0,
        headraceHome: makeTempHome("headrace-gw-v06-failover-res-"),
        accounts: [structuredClone(accA), structuredClone(accB)],
        adapters: new AdapterRegistry([
          {
            name: "failover-res-check",
            supports: () => true,
            complete: async (account, req) => {
              if (account.id === accA.id) {
                reservationsBeforeFailover = failGw.quotaReservations.activeCount(accA.id, NOW);
                return {
                  ok: false,
                  error: {
                    accountId: account.id,
                    provider: account.provider,
                    httpStatus: 429,
                    message: "rate limited",
                  },
                };
              }
              reservationsDuringFailover = {
                first: failGw.quotaReservations.activeCount(accA.id, NOW),
                replacement: failGw.quotaReservations.activeCount(account.id, NOW),
              };
              return {
                ok: true,
                response: {
                  id: "chatcmpl_failover_ok",
                  model: req.model,
                  content: "recovered on B",
                  finishReason: "stop",
                  usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
                },
              };
            },
            probeQuota: async (a) => ({ ok: true, quota: a.quota }),
          },
        ]),
        nowMs: () => NOW,
      });
      try {
        const failRes = await fetch(`${failGw.url}${endpoint}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-headrace-preset": "drain_first",
          },
          body: JSON.stringify({
            model,
            max_tokens: 64,
            messages: [{ role: "user", content: "failover test" }],
          }),
        });
        expect(failRes.status).toBe(200);
        expect(failRes.headers.get("x-headrace-account")).toBe(accB.id);
        expect(failRes.headers.get("x-headrace-attempts")).toBe("2");
        expect(reservationsBeforeFailover).toBe(1);
        expect(reservationsDuringFailover).toEqual({ first: 0, replacement: 1 });
        expect(failGw.quotaReservations.activeCount(undefined, NOW)).toBe(0);
      } finally {
        await failGw.close();
      }
    } finally {
      finishFirst();
      await gw.close();
    }
  });
});
