import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  type AdapterExecutionResult,
  AdapterRegistry,
  type CompletionRequest,
  type CompletionStreamCallbacks,
  MockProviderAdapter,
  type ProviderAdapter,
} from "@headrace/adapters";
import { type AccountRecord, HeadraceStore, composeGoal, createDemoPool } from "@headrace/core";
import { afterEach, describe, expect, it } from "vitest";
import { type RunningGateway, startGateway } from "../src/index.js";

const NOW = Date.parse("2026-12-07T00:30:00.000Z");

class MidStreamFailingAdapter implements ProviderAdapter {
  readonly name = "mid-stream-fail";
  supports(): boolean {
    return true;
  }
  async complete(): Promise<AdapterExecutionResult> {
    throw new Error("not used");
  }
  async completeStream(
    account: AccountRecord,
    request: CompletionRequest,
    callbacks: CompletionStreamCallbacks,
  ): Promise<AdapterExecutionResult> {
    callbacks.onStart?.({ id: "chatcmpl_mid", model: request.model });
    callbacks.onDelta("partial ");
    return {
      ok: false,
      error: {
        accountId: account.id,
        provider: account.provider,
        httpStatus: 502,
        message: "Upstream connection reset mid-stream",
      },
    };
  }
}

describe("Gateway v0.3.0: SSE Streaming, Spillover Savings, Persisted Runs, and MCP Proxy", () => {
  let gw: RunningGateway | null = null;
  let tmpHome = "";

  afterEach(async () => {
    if (gw) {
      await gw.close();
      gw = null;
    }
    if (tmpHome) {
      fs.rmSync(tmpHome, { recursive: true, force: true });
      tmpHome = "";
    }
  });

  it("streams OpenAI & Anthropic SSE with pre-commit 429 failover and updates Spillover Savings Ledger", async () => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-v03-sse-"));
    const mock = new MockProviderAdapter();
    mock.injectFault("codex-pro-2", {
      provider: "openai",
      httpStatus: 429,
      message: "Burst limit hit before stream started",
    });

    gw = await startGateway({
      port: 0,
      headraceHome: tmpHome,
      accounts: createDemoPool(NOW).map((a) => ({ ...a, minPacingMs: 0 })),
      adapters: new AdapterRegistry([mock]),
      nowMs: () => NOW,
    });

    // OpenAI SSE streaming with pre-commit failover + usage chunk
    const oaiRes = await fetch(`${gw.url}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-headrace-task-class": "backend_implementation",
      },
      body: JSON.stringify({
        model: "auto",
        stream: true,
        stream_options: { include_usage: true },
        messages: [{ role: "user", content: "Stream webhook patch" }],
      }),
    });
    expect(oaiRes.status).toBe(200);
    expect(oaiRes.headers.get("content-type")).toContain("text/event-stream");
    expect(oaiRes.headers.get("x-headrace-attempts")).toBe("2");
    const oaiText = await oaiRes.text();
    expect(oaiText).toContain('"chat.completion.chunk"');
    expect(oaiText).toContain('"usage"');
    expect(oaiText).toContain("data: [DONE]");

    // Anthropic SSE streaming
    const antRes = await fetch(`${gw.url}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "auto",
        max_tokens: 128,
        stream: true,
        messages: [{ role: "user", content: "Stream Anthropic answer" }],
      }),
    });
    expect(antRes.status).toBe(200);
    expect(antRes.headers.get("content-type")).toContain("text/event-stream");
    const antText = await antRes.text();
    expect(antText).toContain("event: message_start");
    expect(antText).toContain("event: content_block_start");
    expect(antText).toContain("event: content_block_delta");
    expect(antText).toContain("event: message_delta");
    expect(antText).toContain("event: message_stop");

    // /api/savings reflects both completed streamed requests
    const savingsRes = await fetch(`${gw.url}/api/savings`);
    expect(savingsRes.status).toBe(200);
    const savings = (await savingsRes.json()) as {
      entryCount: number;
      totalTokens: number;
      estimatedAvoidedPaygUsd: number;
    };
    expect(savings.entryCount).toBe(2);
    expect(savings.totalTokens).toBeGreaterThan(0);
    expect(savings.estimatedAvoidedPaygUsd).toBeGreaterThan(0);
  });

  it("emits terminal SSE error frame on mid-stream failure without crashing or failing over", async () => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-v03-mid-"));
    gw = await startGateway({
      port: 0,
      headraceHome: tmpHome,
      accounts: createDemoPool(NOW).map((a) => ({ ...a, minPacingMs: 0 })),
      adapters: new AdapterRegistry([new MidStreamFailingAdapter()]),
      nowMs: () => NOW,
    });

    const res = await fetch(`${gw.url}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "auto",
        stream: true,
        messages: [{ role: "user", content: "Trigger mid-stream error" }],
      }),
    });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain("partial ");
    expect(text).toContain("event: error");
    expect(text).toContain("stream_interrupted");
  });

  it("serves authenticated MCP JSON-RPC tools and persisted /api/runs endpoints", async () => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-v03-mcp-"));
    const store = new HeadraceStore(tmpHome);
    const accounts = createDemoPool(NOW).map((a) => ({ ...a, minPacingMs: 0 }));
    const plan = composeGoal("Verify MCP run listing", accounts, { nowMs: NOW });
    store.saveDagRun({
      schemaVersion: 1,
      runId: "dag-mcp-1",
      planId: plan.planId,
      createdAt: new Date(NOW).toISOString(),
      updatedAt: new Date(NOW).toISOString(),
      status: "completed",
      plan,
      outcomes: [],
      approvedDigests: [],
    });

    gw = await startGateway({
      port: 0,
      headraceHome: tmpHome,
      authToken: "mcp-secret",
      accounts,
      adapters: new AdapterRegistry([new MockProviderAdapter()]),
      nowMs: () => NOW,
    });

    // Unauthenticated MCP call rejected with 401
    const unauth = await fetch(`${gw.url}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
    });
    expect(unauth.status).toBe(401);

    const headers = {
      "content-type": "application/json",
      authorization: "Bearer mcp-secret",
    };

    // initialize
    const init = (await (
      await fetch(`${gw.url}/mcp`, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
      })
    ).json()) as { result: { serverInfo: { name: string; version: string } } };
    expect(init.result.serverInfo).toEqual({ name: "headrace", version: "0.3.0" });

    // tools/list
    const list = (await (
      await fetch(`${gw.url}/mcp`, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
      })
    ).json()) as { result: { tools: Array<{ name: string }> } };
    expect(list.result.tools.map((t) => t.name)).toContain("headrace_spillover_savings");
    expect(list.result.tools.map((t) => t.name)).toContain("headrace_route_task");

    // tools/call headrace_route_task
    const routed = (await (
      await fetch(`${gw.url}/mcp`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: {
            name: "headrace_route_task",
            arguments: { promptSummary: "Fix race condition", taskClass: "backend_implementation" },
          },
        }),
      })
    ).json()) as { result: { structuredContent: { selected: { accountId: string } } } };
    expect(routed.result.structuredContent.selected.accountId).toBe("codex-pro-2");

    // GET /api/runs and /api/runs/:id
    const runsRes = await fetch(`${gw.url}/api/runs`, { headers });
    expect(runsRes.status).toBe(200);
    const runs = (await runsRes.json()) as { runs: Array<{ runId: string }> };
    expect(runs.runs[0]?.runId).toBe("dag-mcp-1");

    const detailRes = await fetch(`${gw.url}/api/runs/dag-mcp-1`, { headers });
    expect(detailRes.status).toBe(200);

    const badRunId = await fetch(`${gw.url}/api/runs/..%2Fsecret`, { headers });
    expect(badRunId.status).toBe(400);
  });
});
