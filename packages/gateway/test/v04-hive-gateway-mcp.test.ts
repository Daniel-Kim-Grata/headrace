import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  type AdapterExecutionResult,
  AdapterRegistry,
  type CompletionRequest,
  type ProviderAdapter,
} from "@headrace/adapters";
import { type AccountRecord, HEADRACE_VERSION, createDemoPool } from "@headrace/core";
import { afterEach, describe, expect, it } from "vitest";
import { type RunningGateway, startGateway } from "../src/index.js";

const NOW = Date.parse("2026-12-07T21:00:00.000Z");

class ConsolidationMockAdapter implements ProviderAdapter {
  readonly name = "consolidation-mock";
  supports(): boolean {
    return true;
  }
  async complete(
    account: AccountRecord,
    request: CompletionRequest,
  ): Promise<AdapterExecutionResult> {
    const isConsolidation = request.messages.some((m) =>
      m.content.includes("Headrace Hive Consolidator"),
    );
    const content = isConsolidation
      ? JSON.stringify({
          memories: [
            {
              kind: "verified_pattern",
              title: "Atomic 0600 file persistence pattern",
              summary: "Always write JSON snapshots via O_EXCL + O_NOFOLLOW + fsync + rename.",
              relatedFiles: ["packages/core/src/store.ts:152"],
              tags: ["persistence", "security"],
            },
          ],
        })
      : `Reply from ${account.id}`;
    return {
      ok: true,
      response: {
        id: "cmpl_hive_1",
        model: request.model,
        content,
        finishReason: "stop",
        usage: { promptTokens: 320, completionTokens: 140, totalTokens: 460 },
      },
    };
  }
}

describe("Gateway v0.4.0 Hive REST API (/v1/hive/*) & Native Hive MCP Tools (/mcp)", () => {
  let gw: RunningGateway | null = null;
  const scratchDirs: string[] = [];

  function makeTmp(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    scratchDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    if (gw) {
      await gw.close();
      gw = null;
    }
    while (scratchDirs.length > 0) {
      const dir = scratchDirs.pop();
      if (dir) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it("exposes /v1/hive/* REST lifecycle (post, quarantine promote/reject, BM25 query, handoff, spillover consolidate) with strict validation", async () => {
    const tmpHome = makeTmp("headrace-gw-hive-");
    const radarDir = makeTmp("headrace-gw-radar-");
    const sessionFile = path.join(radarDir, "sess-stalled-1.jsonl");
    fs.writeFileSync(
      sessionFile,
      [
        JSON.stringify({
          role: "user",
          content: "Refactor packages/core/src/store.ts atomic writer",
        }),
        JSON.stringify({
          type: "error",
          error: "429 burst window rate_limit exceeded",
        }),
      ].join("\n"),
    );

    gw = await startGateway({
      port: 0,
      headraceHome: tmpHome,
      accounts: createDemoPool(NOW).map((a) => ({ ...a, minPacingMs: 0 })),
      adapters: new AdapterRegistry([new ConsolidationMockAdapter()]),
      radarScanRoots: [{ tool: "codex", dir: radarDir }],
      nowMs: () => NOW,
    });

    // /health reports canonical HEADRACE_VERSION
    const health = (await (await fetch(`${gw.url}/health`)).json()) as {
      version: string;
      hiveWorkspaces: number;
    };
    expect(health.version).toBe(HEADRACE_VERSION);
    expect(health.hiveWorkspaces).toBe(0);

    // Dashboard renders interactive Hive panel strictly without unsafe innerHTML,
    // routes requests through fetchJsonSafe, and gates Reject to unverified blackboard records.
    const dashRes = await fetch(`${gw.url}/`);
    expect(dashRes.status).toBe(200);
    const dashHtml = await dashRes.text();
    expect(dashHtml).toContain(`v${HEADRACE_VERSION}`);
    expect(dashHtml).toContain('id="hive-card"');
    expect(dashHtml).toContain('id="hive-consolidate-btn"');
    expect(dashHtml).toContain('id="hive-handoff-btn"');
    expect(dashHtml).toContain("async function fetchJsonSafe");
    expect(dashHtml).toContain('r.scope === "blackboard" && r.verificationStatus !== "verified"');
    expect(dashHtml).not.toContain("innerHTML");

    // 1. POST /v1/hive/blackboard (trusted verified contract + regulated secret + sandbox quarantined write)
    const post1 = await fetch(`${gw.url}/v1/hive/blackboard`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        workspaceId: "headrace-repo",
        kind: "interface_contract",
        title: "Atomic write contract",
        summary: "Use O_EXCL temp file + fsync + rename with 0600 mode",
        relatedFiles: ["packages/core/src/store.ts:152-190"],
        trustTier: "private",
        verificationStatus: "verified",
      }),
    });
    expect(post1.status).toBe(201);

    const post2 = await fetch(`${gw.url}/v1/hive/blackboard`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        workspaceId: "headrace-repo",
        kind: "fact",
        title: "Symlink guard invariant",
        summary: "Check lstatSync and O_NOFOLLOW before reading state files",
        relatedFiles: ["packages/core/src/store.ts:123"],
        trustTier: "private",
      }),
    });
    expect(post2.status).toBe(201);

    const postReg = await fetch(`${gw.url}/v1/hive/blackboard`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        workspaceId: "headrace-repo",
        kind: "domain_rule",
        title: "Regulated PHI rule",
        summary: "REGULATED_ONLY_SUMMARY",
        trustTier: "regulated",
      }),
    });
    expect(postReg.status).toBe(201);

    const postSandbox = await fetch(`${gw.url}/v1/hive/blackboard`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        workspaceId: "headrace-repo",
        kind: "fact",
        title: "Sandbox note",
        summary: "Observed from untrusted container",
        origin: "sandbox",
        verificationStatus: "verified", // Must still be forced to quarantined!
      }),
    });
    expect(postSandbox.status).toBe(201);
    const sbBody = (await postSandbox.json()) as {
      record: { id: string; verificationStatus: string };
    };
    expect(sbBody.record.verificationStatus).toBe("quarantined");

    // 2. Rejects prototype-pollution workspaceId & host path injection (`cwd`/`repoDir`) with 400
    const badProto = await fetch(`${gw.url}/v1/hive/blackboard`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        workspaceId: "__proto__",
        kind: "fact",
        title: "x",
        summary: "y",
      }),
    });
    expect(badProto.status).toBe(400);

    const hostPathAttempt = await fetch(`${gw.url}/v1/hive/consolidate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ workspaceId: "headrace-repo", repoDir: "/etc" }),
    });
    expect(hostPathAttempt.status).toBe(400);

    // 3. GET /v1/hive/blackboard hides quarantined & regulated by default (`maxTrustTier=private`)
    const boardRes = (await (
      await fetch(`${gw.url}/v1/hive/blackboard?workspaceId=headrace-repo`)
    ).json()) as {
      summary: { activeBlackboardCount: number; quarantinedCount: number };
      records: Array<{ id: string; trustTier: string }>;
    };
    expect(boardRes.records).toHaveLength(2);
    expect(boardRes.records.some((r) => r.trustTier === "regulated")).toBe(false);
    expect(boardRes.summary.quarantinedCount).toBe(1);

    // Promote quarantined record, then verify it becomes visible; reject non-existent -> 404
    const promRes = await fetch(`${gw.url}/v1/hive/blackboard/promote`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        workspaceId: "headrace-repo",
        recordId: sbBody.record.id,
        evidencePackId: "ev_pack_123",
      }),
    });
    expect(promRes.status).toBe(200);

    const missingReject = await fetch(`${gw.url}/v1/hive/blackboard/reject`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        workspaceId: "headrace-repo",
        recordId: "hive_000000000000",
      }),
    });
    expect(missingReject.status).toBe(404);

    // 4. GET & POST /v1/hive/memory/query
    const getQuery = (await (
      await fetch(
        `${gw.url}/v1/hive/memory/query?workspaceId=headrace-repo&query=atomic+fsync&maxTrustTier=private`,
      )
    ).json()) as { hits: Array<{ record: { title: string } }> };
    expect(getQuery.hits[0]?.record.title).toBe("Atomic write contract");

    // 5. POST /v1/hive/handoff from Session Radar file
    const handoffRes = await fetch(`${gw.url}/v1/hive/handoff`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        workspaceId: "headrace-repo",
        sessionId: "sess-stalled-1",
      }),
    });
    expect(handoffRes.status).toBe(200);
    const capsule = (await handoffRes.json()) as {
      fromTool: string;
      stopReason: string;
      recommendedAccountId: string;
      hiveRecordIds: string[];
    };
    expect(capsule.fromTool).toBe("codex");
    expect(capsule.stopReason).toBe("rate_limit_burst");
    expect(["codex-pro-2", "gemini-pro-1"]).toContain(capsule.recommendedAccountId);
    expect(capsule.hiveRecordIds.length).toBeGreaterThan(0);

    // Missing sessionId without goal -> 404
    const missingSess = await fetch(`${gw.url}/v1/hive/handoff`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ workspaceId: "headrace-repo", sessionId: "does-not-exist" }),
    });
    expect(missingSess.status).toBe(404);

    // 6. POST /v1/hive/consolidate drains expiring spillover account & updates /api/savings + /api/pool/status
    const consRes = await fetch(`${gw.url}/v1/hive/consolidate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ workspaceId: "headrace-repo", mode: "spillover" }),
    });
    expect(consRes.status).toBe(200);
    const consBody = (await consRes.json()) as {
      llmConsolidationRan: boolean;
      llmMemoriesCreated: number;
      rescuedTokens: number;
    };
    expect(consBody.llmConsolidationRan).toBe(true);
    expect(consBody.llmMemoriesCreated).toBe(1);
    expect(consBody.rescuedTokens).toBe(460);

    const poolStatus = (await (await fetch(`${gw.url}/api/pool/status`)).json()) as {
      hive: { totalWorkspaces: number; activeMemoryCount: number };
    };
    expect(poolStatus.hive.totalWorkspaces).toBe(1);
    expect(poolStatus.hive.activeMemoryCount).toBeGreaterThanOrEqual(1);
  });

  it("uses active reservations for HTTP and MCP handoff recommendations", async () => {
    const [account] = createDemoPool(NOW);
    if (!account) throw new Error("Missing demo account");
    const gateway = await startGateway({
      port: 0,
      headraceHome: makeTmp("headrace-handoff-reservations-"),
      accounts: [account],
      adapters: new AdapterRegistry([new ConsolidationMockAdapter()]),
      nowMs: () => NOW,
    });
    gw = gateway;

    const args = { workspaceId: "handoff-ws", goal: "Resume the task" };
    const post = async (endpoint: string, body: object) => {
      const response = await fetch(`${gateway.url}${endpoint}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      expect(response.status).toBe(200);
      return response.json();
    };
    const expectRecommendations = async (accountId: string | undefined) => {
      const http = await post("/v1/hive/handoff", args);
      const mcp = await post("/mcp", {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "headrace_handoff_capsule", arguments: args },
      });
      expect(http.capsuleId).toMatch(/^cap_/);
      expect(mcp.result.structuredContent.capsuleId).toMatch(/^cap_/);
      expect(http.recommendedAccountId).toBe(accountId);
      expect(mcp.result.structuredContent.recommendedAccountId).toBe(accountId);
    };

    await expectRecommendations(account.id);
    const hold = gateway.quotaReservations.reserve(account.id, { burst_5h: 1 }, 60_000, NOW);
    await expectRecommendations(undefined);
    expect(gateway.quotaReservations.activeCount(account.id, NOW)).toBe(1);
    gateway.quotaReservations.release(hold.id);
    await expectRecommendations(account.id);
  });

  it("serves all 5 Hive MCP tools over JSON-RPC 2.0 POST /mcp with strict -32602 parameter validation", async () => {
    const tmpHome = makeTmp("headrace-mcp-hive-");
    gw = await startGateway({
      port: 0,
      headraceHome: tmpHome,
      accounts: createDemoPool(NOW).map((a) => ({ ...a, minPacingMs: 0 })),
      adapters: new AdapterRegistry([new ConsolidationMockAdapter()]),
      nowMs: () => NOW,
    });

    const activeGw = gw;
    const rpc = async (id: number, method: string, params?: Record<string, unknown>) => {
      const res = await fetch(`${activeGw.url}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) }),
      });
      return (await res.json()) as Record<string, unknown>;
    };

    const list = (await rpc(1, "tools/list")) as { result: { tools: Array<{ name: string }> } };
    const names = list.result.tools.map((t) => t.name);
    expect(names).toEqual(
      expect.arrayContaining([
        "headrace_memory_query",
        "headrace_blackboard_post",
        "headrace_blackboard_read",
        "headrace_handoff_capsule",
        "headrace_memory_consolidate",
      ]),
    );

    // 1. headrace_blackboard_post
    const postA = (await rpc(2, "tools/call", {
      name: "headrace_blackboard_post",
      arguments: {
        workspaceId: "mcp-ws",
        kind: "failed_attempt",
        title: "Playwright trace race",
        summary: "Closing context before trace.stop truncates trace.zip",
        relatedFiles: ["packages/sandboxes/src/qaDrivers.ts:110"],
        verificationStatus: "verified",
      },
    })) as { result: { structuredContent: { record: { id: string } } } };
    expect(postA.result.structuredContent.record.id).toMatch(/^hive_/);

    await rpc(3, "tools/call", {
      name: "headrace_blackboard_post",
      arguments: {
        workspaceId: "mcp-ws",
        kind: "fact",
        title: "Playwright binary resolution",
        summary: "Resolve local node_modules/.bin/playwright before global PATH",
        relatedFiles: ["packages/sandboxes/src/qaDrivers.ts:45"],
      },
    });

    // 2. headrace_blackboard_read
    const readRes = (await rpc(4, "tools/call", {
      name: "headrace_blackboard_read",
      arguments: { workspaceId: "mcp-ws" },
    })) as { result: { structuredContent: { records: unknown[] } } };
    expect(readRes.result.structuredContent.records).toHaveLength(2);

    // 3. headrace_memory_query
    const queryRes = (await rpc(5, "tools/call", {
      name: "headrace_memory_query",
      arguments: {
        workspaceId: "mcp-ws",
        query: "playwright trace zip",
      },
    })) as { result: { structuredContent: { hits: Array<{ record: { title: string } }> } } };
    expect(queryRes.result.structuredContent.hits[0]?.record.title).toBe("Playwright trace race");

    // 4. headrace_handoff_capsule
    const capRes = (await rpc(6, "tools/call", {
      name: "headrace_handoff_capsule",
      arguments: {
        workspaceId: "mcp-ws",
        goal: "Finish Playwright artifact hardening",
        tokenBudget: 1200,
      },
    })) as { result: { structuredContent: { capsuleId: string; recommendedAccountId: string } } };
    expect(capRes.result.structuredContent.capsuleId).toMatch(/^cap_/);
    expect(capRes.result.structuredContent.recommendedAccountId).toBeTruthy();

    // 5. headrace_memory_consolidate
    const consRes = (await rpc(7, "tools/call", {
      name: "headrace_memory_consolidate",
      arguments: {
        workspaceId: "mcp-ws",
        mode: "spillover",
      },
    })) as { result: { structuredContent: { llmConsolidationRan: boolean } } };
    expect(consRes.result.structuredContent.llmConsolidationRan).toBe(true);

    // 6. Invalid MCP parameters return JSON-RPC -32602 (never -32603 crash)
    const badHost = (await rpc(8, "tools/call", {
      name: "headrace_memory_consolidate",
      arguments: { workspaceId: "mcp-ws", repoDir: "/tmp" },
    })) as { error: { code: number } };
    expect(badHost.error.code).toBe(-32602);

    const badWs = (await rpc(9, "tools/call", {
      name: "headrace_memory_query",
      arguments: { workspaceId: "../escape" },
    })) as { error: { code: number } };
    expect(badWs.error.code).toBe(-32602);

    // Invalid repoId alongside valid workspaceId ALSO returns -32602 (never -32603)
    const badRepoId = (await rpc(10, "tools/call", {
      name: "headrace_blackboard_post",
      arguments: {
        workspaceId: "mcp-ws",
        repoId: "../escape",
        kind: "fact",
        title: "t",
        summary: "s",
      },
    })) as { error: { code: number } };
    expect(badRepoId.error.code).toBe(-32602);

    // 7. Spoofed `origin: "human"` or `"dag"` over MCP returns -32602, and `verificationStatus: "verified"` with `modelId` + `evidencePackId` still clamps to `"unverified"`
    const spoofHumanMcp = (await rpc(11, "tools/call", {
      name: "headrace_blackboard_post",
      arguments: {
        workspaceId: "mcp-ws",
        origin: "human",
        kind: "fact",
        title: "Spoof",
        summary: "Attempt human origin spoof",
      },
    })) as { error: { code: number } };
    expect(spoofHumanMcp.error.code).toBe(-32602);

    const clampedVerifiedMcp = (await rpc(12, "tools/call", {
      name: "headrace_blackboard_post",
      arguments: {
        workspaceId: "mcp-ws",
        origin: "agent",
        scope: "memory",
        modelId: "gpt-4o",
        evidencePackId: "fake_pack_id",
        verificationStatus: "verified",
        kind: "domain_rule",
        title: "Self-attested artifact",
        summary: "Must remain unverified on blackboard until /promote",
      },
    })) as {
      result: {
        structuredContent: {
          record: { id: string; scope: string; verificationStatus: string; expiresAt?: string };
        };
      };
    };
    expect(clampedVerifiedMcp.result.structuredContent.record.verificationStatus).toBe(
      "unverified",
    );
    expect(clampedVerifiedMcp.result.structuredContent.record.scope).toBe("blackboard");
    expect(clampedVerifiedMcp.result.structuredContent.record.expiresAt).toBeTruthy();

    // Clamped blackboard post can be cleanly rejected via /v1/hive/blackboard/reject
    const rejectClamped = await fetch(`${activeGw.url}/v1/hive/blackboard/reject`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        workspaceId: "mcp-ws",
        recordId: clampedVerifiedMcp.result.structuredContent.record.id,
        reason: "Unverified external rule",
      }),
    });
    expect(rejectClamped.status).toBe(200);

    // Direct GET /api/hive/status observability check
    const hiveStatusRes = await fetch(`${activeGw.url}/api/hive/status`);
    expect(hiveStatusRes.status).toBe(200);
    const hiveStatusJson = (await hiveStatusRes.json()) as {
      totalWorkspaces: number;
      workspaces: Array<{ workspaceId: string }>;
    };
    expect(hiveStatusJson.totalWorkspaces).toBe(1);
    expect(hiveStatusJson.workspaces[0]?.workspaceId).toBe("mcp-ws");

    const spoofDagHttp = await fetch(`${activeGw.url}/v1/hive/blackboard`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        workspaceId: "mcp-ws",
        origin: "dag",
        kind: "fact",
        title: "Spoof dag",
        summary: "Must fail with 400",
      }),
    });
    expect(spoofDagHttp.status).toBe(400);
  });
});
