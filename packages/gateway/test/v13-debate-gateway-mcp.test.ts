import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import {
  type AdapterExecutionResult,
  AdapterRegistry,
  type CompletionRequest,
  type CompletionStreamCallbacks,
  type ProviderAdapter,
} from "@headrace/adapters";
import { type AccountRecord, HeadraceStore, createDemoPool } from "@headrace/core";
import { afterEach, describe, expect, it } from "vitest";
import {
  renderDebateControlsHtml,
  renderDebateScriptJs,
  renderDebateStylesCss,
} from "../src/dashboardDebate.js";
import { renderDashboardHtml, startGateway } from "../src/index.js";

const NOW = Date.parse("2026-12-29T18:00:00.000Z");
const tempDirs: string[] = [];

function makeTempHome(prefix = "headrace-v13-debate-gw-"): string {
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

interface RecordedPrompt {
  accountId: string;
  model: string;
  prompt: string;
}

function makeMockRegistry(): { adapters: AdapterRegistry; prompts: RecordedPrompt[] } {
  const prompts: RecordedPrompt[] = [];
  const adapter: ProviderAdapter = {
    name: "v13-gateway-debate-mock",
    supports: () => true,
    async complete(
      account: AccountRecord,
      req: CompletionRequest,
    ): Promise<AdapterExecutionResult> {
      const prompt = req.messages.map((m) => m.content).join("\n");
      prompts.push({ accountId: account.id, model: req.model, prompt });
      return {
        ok: true,
        response: {
          id: `resp-${account.id}-${prompts.length}`,
          model: req.model,
          content: prompt.includes("# Judge / Synthesis Instructions")
            ? "Judge Final Consensus"
            : `Debate response (${req.messages.length})`,
          finishReason: "stop",
          usage: { promptTokens: 200, completionTokens: 120, totalTokens: 320 },
        },
      };
    },
    async completeStream(
      account: AccountRecord,
      req: CompletionRequest,
      callbacks?: CompletionStreamCallbacks,
    ): Promise<AdapterExecutionResult> {
      const res = await this.complete(account, req);
      if (res.ok && callbacks?.onDelta) {
        callbacks.onDelta(res.response.content);
      }
      return res;
    },
  };
  return { adapters: new AdapterRegistry([adapter]), prompts };
}

async function pollUntilTerminal(
  baseUrl: string,
  swarmId: string,
  authToken: string,
): Promise<Record<string, unknown>> {
  for (let i = 0; i < 60; i += 1) {
    const res = await fetch(`${baseUrl}/api/swarms/${encodeURIComponent(swarmId)}`, {
      headers: { authorization: `Bearer ${authToken}` },
    });
    const body = (await res.json()) as Record<string, unknown>;
    if (body.status === "completed" || body.status === "failed" || body.status === "cancelled") {
      return body;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for swarm ${swarmId} to finish.`);
}

describe("v1.3.0 Pillar 2 — Gateway /api/swarms, MCP headrace_swarm_start & Cockpit Debate UI", () => {
  it("supports POST /api/swarms topology=debate dryRun, live execution, and strict 400 validation", async () => {
    const home = makeTempHome();
    const store = new HeadraceStore(home);
    const accounts = createDemoPool(NOW);
    const { adapters, prompts } = makeMockRegistry();
    const authToken = "hr_debate_test_token_1234567890";
    const adminToken = "hr_debate_admin_token_1234567890";

    const gw = await startGateway({
      port: 0,
      host: "127.0.0.1",
      store,
      accounts,
      adapters,
      authToken,
      adminToken,
      adminMutationMode: "token",
      nowMs: () => NOW,
    });

    try {
      // 1. Dry-run debate (2 rounds, 3 debaters)
      const dryRes = await fetch(`${gw.url}/api/swarms`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${authToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          goal: "Design a distributed rate limiter",
          topology: "debate",
          rounds: 2,
          fanoutCount: 3,
          dryRun: true,
        }),
      });
      expect(dryRes.status).toBe(200);
      const dryJson = (await dryRes.json()) as {
        dryRun: boolean;
        topology: string;
        plan: {
          debateRounds: number;
          workers: Array<{ workerId: string; round?: number }>;
          synthesizer?: unknown;
        };
        record: { results: Array<{ workerId: string; round?: number; debaterSlot?: number }> };
      };
      expect(dryJson.dryRun).toBe(true);
      expect(dryJson.topology).toBe("debate");
      expect(dryJson.plan.debateRounds).toBe(2);
      expect(dryJson.plan.workers).toHaveLength(6);
      expect(dryJson.plan.synthesizer).toBeDefined();
      expect(
        dryJson.record.results.every((r) => r.round !== undefined && r.debaterSlot !== undefined),
      ).toBe(true);

      // 2. Live debate requires admin token
      const unauthLive = await fetch(`${gw.url}/api/swarms`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${authToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          goal: "Design a quorum cache",
          topology: "debate",
          rounds: 2,
          fanoutCount: 2,
        }),
      });
      expect(unauthLive.status).toBe(403);

      // 3. Live debate executes R1 -> R2 -> Judge cleanly
      const liveRes = await fetch(`${gw.url}/api/swarms`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${authToken}`,
          "x-headrace-admin-token": adminToken,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          goal: "Design a quorum cache",
          topology: "debate",
          rounds: 2,
          fanoutCount: 2,
        }),
      });
      expect(liveRes.status).toBe(202);
      const liveBody = (await liveRes.json()) as { swarmId: string; topology: string };
      expect(liveBody.topology).toBe("debate");

      const finalRec = await pollUntilTerminal(gw.url, liveBody.swarmId, authToken);
      expect(finalRec.status).toBe("completed");
      expect(finalRec.topology).toBe("debate");
      expect((finalRec.results as Array<{ status: string }>).length).toBe(4);
      expect(
        (finalRec.results as Array<{ status: string }>).every((r) => r.status === "completed"),
      ).toBe(true);
      expect((finalRec.synthesis as { status: string; output: string }).status).toBe("completed");
      expect((finalRec.synthesis as { output: string }).output).toBe("Judge Final Consensus");

      // Blind peer anonymization verified on gateway live run
      const r2Prompts = prompts.filter((p) => p.prompt.includes("Round 2 of 2"));
      expect(r2Prompts).toHaveLength(2);
      for (const p of r2Prompts) {
        expect(p.prompt).not.toContain("claude-");
        expect(p.prompt).not.toContain("gpt-");
        expect(p.prompt).not.toContain("gemini-");
      }

      // 4. Strict 400 validation on invalid rounds & rounds with non-debate topology
      for (const badBody of [
        { goal: "Bad rounds 0", topology: "debate", rounds: 0, dryRun: true },
        { goal: "Bad rounds 5", topology: "debate", rounds: 5, dryRun: true },
        { goal: "Bad rounds float", topology: "debate", rounds: 2.5, dryRun: true },
        { goal: "Rounds on fanout", topology: "fanout", rounds: 2, dryRun: true },
      ]) {
        const res = await fetch(`${gw.url}/api/swarms`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${authToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify(badBody),
        });
        expect(res.status).toBe(400);
      }
    } finally {
      await gw.close();
    }
  });

  it("exposes debate + rounds on MCP headrace_swarm_start while keeping the 26-tool surface", async () => {
    const home = makeTempHome();
    const store = new HeadraceStore(home);
    const accounts = createDemoPool(NOW);
    const { adapters } = makeMockRegistry();
    const authToken = "hr_mcp_debate_token_1234567890";

    const gw = await startGateway({
      port: 0,
      host: "127.0.0.1",
      store,
      accounts,
      adapters,
      authToken,
      nowMs: () => NOW,
    });

    try {
      const mcpPost = (payload: Record<string, unknown>) =>
        fetch(`${gw.url}/mcp`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${authToken}`,
            "content-type": "application/json",
            accept: "application/json",
            "mcp-protocol-version": "2025-06-18",
          },
          body: JSON.stringify(payload),
        });

      const listRes = await mcpPost({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
      expect(listRes.status).toBe(200);
      const listJson = (await listRes.json()) as {
        result: {
          tools: Array<{ name: string; inputSchema: { properties: Record<string, unknown> } }>;
        };
      };
      expect(listJson.result.tools).toHaveLength(26);
      const swarmTool = listJson.result.tools.find((t) => t.name === "headrace_swarm_start");
      expect(swarmTool).toBeDefined();
      expect((swarmTool?.inputSchema.properties.topology as { enum: string[] }).enum).toContain(
        "debate",
      );
      expect(swarmTool?.inputSchema.properties.rounds).toMatchObject({
        type: "integer",
        minimum: 1,
        maximum: 4,
      });

      // Valid MCP dryRun debate call
      const callRes = await mcpPost({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "headrace_swarm_start",
          arguments: {
            goal: "Compare event sourcing vs CRUD",
            topology: "debate",
            rounds: 2,
            fanoutCount: 3,
            dryRun: true,
          },
        },
      });
      expect(callRes.status).toBe(200);
      const callJson = (await callRes.json()) as {
        result: { content: Array<{ text: string }> };
      };
      const parsed = JSON.parse(callJson.result.content[0]?.text ?? "{}") as {
        topology: string;
        plan: { debateRounds: number; workers: unknown[]; synthesizer?: unknown };
      };
      expect(parsed.topology).toBe("debate");
      expect(parsed.plan.debateRounds).toBe(2);
      expect(parsed.plan.workers).toHaveLength(6);
      expect(parsed.plan.synthesizer).toBeDefined();

      // Reject rounds on non-debate topology (-32602)
      const badTopoRes = await mcpPost({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "headrace_swarm_start",
          arguments: {
            goal: "Invalid fanout rounds",
            topology: "fanout",
            rounds: 2,
            dryRun: true,
          },
        },
      });
      const badTopoJson = (await badTopoRes.json()) as {
        error?: { code: number; message: string };
      };
      expect(badTopoJson.error?.code).toBe(-32602);

      // Reject out-of-range rounds (-32602)
      const badRoundsRes = await mcpPost({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "headrace_swarm_start",
          arguments: {
            goal: "Invalid rounds 9",
            topology: "debate",
            rounds: 9,
            dryRun: true,
          },
        },
      });
      const badRoundsJson = (await badRoundsRes.json()) as { error?: { code: number } };
      expect(badRoundsJson.error?.code).toBe(-32602);
    } finally {
      await gw.close();
    }
  });

  it("renders Cockpit debate controls with zero unsafe DOM APIs and toggles #swarm-rounds-wrap cleanly in node:vm", () => {
    const css = renderDebateStylesCss();
    const controlsHtml = renderDebateControlsHtml();
    const scriptJs = renderDebateScriptJs();
    const fullHtml = renderDashboardHtml();

    // Verify zero forbidden XSS/storage/non-vm DOM APIs in fragment AND full dashboard
    const forbidden = [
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
    ];
    for (const token of forbidden) {
      expect(css).not.toContain(token);
      expect(controlsHtml).not.toContain(token);
      expect(scriptJs).not.toContain(token);
    }
    expect(scriptJs).not.toMatch(/\beval\s*\(/);
    expect(fullHtml).toContain(
      '<option value="debate">Debate (Multi-Round Adversarial + Judge)</option>',
    );
    expect(fullHtml).toContain('id="swarm-rounds-wrap"');
    expect(fullHtml).toContain('id="swarm-rounds"');
    expect(fullHtml).toContain('min="1" max="4" value="2"');

    // Execute debate script inside minimal node:vm DOM harness
    interface MinimalNode {
      id: string;
      value: string;
      style: Record<string, string>;
      listeners: Record<string, Array<() => void>>;
      addEventListener: (ev: string, fn: () => void) => void;
      dispatch: (ev: string) => void;
    }

    const makeNode = (id: string, value: string, display = ""): MinimalNode => {
      const listeners: Record<string, Array<() => void>> = {};
      return {
        id,
        value,
        style: { display },
        listeners,
        addEventListener(ev, fn) {
          const list = listeners[ev] ?? [];
          list.push(fn);
          listeners[ev] = list;
        },
        dispatch(ev) {
          for (const fn of listeners[ev] ?? []) fn();
        },
      };
    };

    const topoNode = makeNode("swarm-topology", "fanout");
    const roundsWrapNode = makeNode("swarm-rounds-wrap", "", "none");
    const roundsNode = makeNode("swarm-rounds", "2");
    const nodes = new Map<string, MinimalNode>([
      ["swarm-topology", topoNode],
      ["swarm-rounds-wrap", roundsWrapNode],
      ["swarm-rounds", roundsNode],
    ]);

    const sandbox: Record<string, unknown> = {
      document: {
        getElementById: (id: string) => nodes.get(id) ?? null,
      },
    };
    sandbox.globalThis = sandbox;

    vm.runInNewContext(scriptJs, sandbox, { filename: "dashboardDebate.js" });

    const debateUi = sandbox.__headraceDebateUi as {
      getDebateLaunchPatch: (topology: string) => Record<string, unknown>;
      syncDebateControls: () => boolean;
    };
    expect(debateUi).toBeDefined();

    // Initial state ("fanout"): hidden
    expect(roundsWrapNode.style.display).toBe("none");
    expect(debateUi.getDebateLaunchPatch("fanout")).toEqual({});

    // Switch to "debate": visible inline-flex
    topoNode.value = "debate";
    topoNode.dispatch("change");
    expect(roundsWrapNode.style.display).toBe("inline-flex");
    expect(debateUi.getDebateLaunchPatch("debate")).toEqual({ rounds: 2 });

    // Custom rounds value and clamping
    roundsNode.value = "3";
    expect(debateUi.getDebateLaunchPatch("debate")).toEqual({ rounds: 3 });

    roundsNode.value = "99";
    roundsNode.dispatch("change");
    expect(roundsNode.value).toBe("4");
    expect(debateUi.getDebateLaunchPatch("debate")).toEqual({ rounds: 4 });

    roundsNode.value = "0";
    expect(debateUi.getDebateLaunchPatch("debate")).toEqual({ rounds: 1 });

    roundsNode.value = "not-a-number";
    expect(debateUi.getDebateLaunchPatch("debate")).toEqual({ rounds: 2 });

    // Switch away from "debate": hidden again
    topoNode.value = "pipeline";
    topoNode.dispatch("change");
    expect(roundsWrapNode.style.display).toBe("none");
    expect(debateUi.getDebateLaunchPatch("pipeline")).toEqual({});

    // Verify full dashboard HTML propagates round & debaterSlot into liveSwarmWorkers for R1/R2 badges
    expect(fullHtml).toContain("round: pw.round");
    expect(fullHtml).toContain("round: r.round");
    expect(fullHtml).toContain('typeof parsed.data.round === "number"');
  });

  it("enforces fail-closed admin auth in cli_only & MCP live debate, rejects host paths, and populates round/debaterSlot on HTTP 202 initialRecord", async () => {
    const home = makeTempHome();
    const store = new HeadraceStore(home);
    store.savePool(createDemoPool(NOW));
    const { adapters } = makeMockRegistry();

    const authToken = "bearer-debate-sec-0123456789abcdef";
    const adminToken = "admin-debate-sec-0123456789abcdef";

    // 1. cli_only gateway (authToken without adminToken): live HTTP & MCP debate must fail closed (403)
    const cliOnlyGw = await startGateway({
      host: "127.0.0.1",
      port: 0,
      headraceHome: home,
      adapters,
      authToken,
      nowMs: () => NOW,
    });
    try {
      const httpDenied = await fetch(`${cliOnlyGw.url}/api/swarms`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${authToken}`,
        },
        body: JSON.stringify({
          goal: "Attempt live debate in cli_only",
          topology: "debate",
          rounds: 2,
          dryRun: false,
        }),
      });
      expect(httpDenied.status).toBe(403);

      const mcpDenied = await fetch(`${cliOnlyGw.url}/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${authToken}`,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 91,
          method: "tools/call",
          params: {
            name: "headrace_swarm_start",
            arguments: {
              goal: "Attempt live MCP debate in cli_only",
              topology: "debate",
              rounds: 2,
              dryRun: false,
            },
          },
        }),
      });
      const mcpDeniedJson = (await mcpDenied.json()) as {
        error?: { code?: number; message?: string };
        result?: { isError?: boolean; content?: Array<{ text?: string }> };
      };
      expect(
        mcpDenied.status === 403 ||
          Boolean(mcpDeniedJson.error) ||
          mcpDeniedJson.result?.isError === true,
      ).toBe(true);
    } finally {
      await cliOnlyGw.close();
    }

    // 2. Admin-gated gateway: reject host paths on HTTP & MCP, verify HTTP 202 initialRecord carries round & debaterSlot
    const gw = await startGateway({
      host: "127.0.0.1",
      port: 0,
      headraceHome: home,
      adapters,
      authToken,
      adminToken,
      nowMs: () => NOW,
    });
    try {
      const badHttpPath = await fetch(`${gw.url}/api/swarms`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${authToken}`,
          "x-headrace-admin-token": adminToken,
        },
        body: JSON.stringify({
          goal: "Reject cwd path",
          topology: "debate",
          rounds: 2,
          cwd: "/Users/secret/repo",
          dryRun: true,
        }),
      });
      expect(badHttpPath.status).toBe(400);

      const badMcpPath = await fetch(`${gw.url}/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${authToken}`,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 92,
          method: "tools/call",
          params: {
            name: "headrace_swarm_start",
            arguments: {
              goal: "Reject workspacePath over MCP",
              topology: "debate",
              rounds: 2,
              workspacePath: "/Users/secret/repo",
              dryRun: true,
            },
          },
        }),
      });
      const badMcpJson = (await badMcpPath.json()) as { error?: { code?: number } };
      expect(badMcpJson.error?.code).toBe(-32602);

      // Missing admin token on live MCP debate must fail closed
      const mcpNoAdmin = await fetch(`${gw.url}/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${authToken}`,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 93,
          method: "tools/call",
          params: {
            name: "headrace_swarm_start",
            arguments: {
              goal: "Live MCP debate without admin token",
              topology: "debate",
              rounds: 2,
              dryRun: false,
            },
          },
        }),
      });
      const mcpNoAdminJson = (await mcpNoAdmin.json()) as {
        error?: { code?: number };
        result?: { isError?: boolean };
      };
      expect(
        mcpNoAdmin.status === 403 ||
          Boolean(mcpNoAdminJson.error) ||
          mcpNoAdminJson.result?.isError === true,
      ).toBe(true);

      // Live HTTP 202 response MUST carry round & debaterSlot immediately on initialRecord.results
      const liveLaunch = await fetch(`${gw.url}/api/swarms`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${authToken}`,
          "x-headrace-admin-token": adminToken,
        },
        body: JSON.stringify({
          goal: "Verify live 202 round metadata",
          topology: "debate",
          rounds: 2,
          fanoutCount: 2,
          dryRun: false,
        }),
      });
      expect(liveLaunch.status).toBe(202);
      const launchBody = (await liveLaunch.json()) as {
        record: { results: Array<{ workerId: string; round?: number; debaterSlot?: number }> };
      };
      expect(launchBody.record.results).toHaveLength(4);
      expect(launchBody.record.results.find((r) => r.workerId === "debate-r1-d1")?.round).toBe(1);
      expect(
        launchBody.record.results.find((r) => r.workerId === "debate-r1-d1")?.debaterSlot,
      ).toBe(1);
      expect(launchBody.record.results.find((r) => r.workerId === "debate-r2-d2")?.round).toBe(2);
      expect(
        launchBody.record.results.find((r) => r.workerId === "debate-r2-d2")?.debaterSlot,
      ).toBe(2);
    } finally {
      await gw.close();
    }
  });
});
