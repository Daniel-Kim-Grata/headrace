import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  type AdapterExecutionResult,
  AdapterRegistry,
  type CompletionRequest,
  type CompletionStreamCallbacks,
  type ProviderAdapter,
} from "@headrace/adapters";
import {
  type AccountRecord,
  HeadraceStore,
  type SwarmRunRecord,
  createDemoPool,
} from "@headrace/core";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildDebateWorkersWithModels,
  formatDebateSwarmFooter,
  formatDebateWorkerLine,
  parseDebateRoundsFlag,
} from "../src/debateSwarmCli.js";
import { type CliRuntimeDeps, runCli } from "../src/index.js";

const NOW = Date.parse("2026-12-29T18:00:00.000Z");
const tempDirs: string[] = [];

function makeTempHome(prefix = "headrace-v13-debate-cli-"): string {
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

async function execCli(
  argv: string[],
  deps?: CliRuntimeDeps,
): Promise<{ code: number; out: string; err: string }> {
  const outLines: string[] = [];
  const errLines: string[] = [];
  const code = await runCli(
    argv,
    {
      stdout: (line) => outLines.push(line),
      stderr: (line) => errLines.push(line),
    },
    deps,
  );
  return { code, out: outLines.join("\n"), err: errLines.join("\n") };
}

function seedMultiFamilyHome(): string {
  const home = makeTempHome();
  const store = new HeadraceStore(home);
  store.savePool(createDemoPool(NOW));
  return home;
}

function makeMockAdapters(): AdapterRegistry {
  const adapter: ProviderAdapter = {
    name: "v13-cli-debate-mock",
    supports: () => true,
    async complete(
      account: AccountRecord,
      req: CompletionRequest,
    ): Promise<AdapterExecutionResult> {
      const prompt = req.messages.map((m) => m.content).join("\n");
      return {
        ok: true,
        response: {
          id: `resp-${account.id}-${req.model}`,
          model: req.model,
          content: prompt.includes("# Judge / Synthesis Instructions")
            ? "Battle-Tested Consensus Answer from CLI Judge"
            : "Debater position from CLI mock",
          finishReason: "stop",
          usage: { promptTokens: 200, completionTokens: 100, totalTokens: 300 },
        },
      };
    },
    async completeStream(
      account: AccountRecord,
      req: CompletionRequest,
      callbacks?: CompletionStreamCallbacks,
    ) {
      const res = await this.complete(account, req);
      if (res.ok && callbacks?.onDelta) {
        callbacks.onDelta(res.response.content);
      }
      return res;
    },
  };
  return new AdapterRegistry([adapter]);
}

describe("v1.3.0 Pillar 2 — CLI debateSwarmCli helpers & headrace swarm run --mode debate", () => {
  it("validates --rounds flag cleanly for debate vs non-debate modes", () => {
    expect(parseDebateRoundsFlag(undefined, "fanout")).toEqual({ ok: true });
    expect(parseDebateRoundsFlag("2", "debate")).toEqual({ ok: true, rounds: 2 });
    expect(parseDebateRoundsFlag("4", "debate")).toEqual({ ok: true, rounds: 4 });

    const wrongMode = parseDebateRoundsFlag("2", "fanout");
    expect(wrongMode.ok).toBe(false);
    if (!wrongMode.ok) expect(wrongMode.error).toContain("--mode debate");

    for (const bad of ["0", "5", "9", "-1", "2.5", "abc", true]) {
      const res = parseDebateRoundsFlag(bad as string | boolean, "debate");
      expect(res.ok).toBe(false);
    }
  });

  it("formats debate worker lines and footer cleanly with zero PII", () => {
    const line = formatDebateWorkerLine({
      workerId: "debate-r2-d1",
      role: "reviewer",
      title: "Round 2 Critique & Rebuttal — Debater A",
      round: 2,
      debaterSlot: 1,
      status: "completed",
      accountId: "claude-max-1",
      modelId: "claude-opus-4-6",
      family: "anthropic",
      durationMs: 155,
      attempts: 1,
    });
    expect(line).toContain("[R2]");
    expect(line).toContain("Debater A");
    expect(line).toContain("completed");
    expect(line).toContain("claude-max-1/claude-opus-4-6");
    expect(line).toContain("[anthropic]");
    expect(line).toContain("155ms");

    const mockRecord: SwarmRunRecord = {
      schemaVersion: 1,
      swarmId: "swarm-debate-1",
      goal: "Test goal",
      topology: "debate",
      status: "completed",
      preset: "balanced",
      createdAt: new Date(NOW).toISOString(),
      updatedAt: new Date(NOW).toISOString(),
      spec: {
        swarmId: "swarm-debate-1",
        goal: "Test goal",
        topology: "debate",
        debateRounds: 2,
        workers: [],
      },
      results: [
        {
          workerId: "debate-r1-d1",
          role: "researcher",
          title: "Round 1 Draft — Debater A",
          round: 1,
          debaterSlot: 1,
          status: "completed",
          family: "anthropic",
          attempts: 1,
        },
        {
          workerId: "debate-r1-d2",
          role: "researcher",
          title: "Round 1 Draft — Debater B",
          round: 1,
          debaterSlot: 2,
          status: "completed",
          family: "openai",
          attempts: 1,
        },
        {
          workerId: "debate-r2-d1",
          role: "reviewer",
          title: "Round 2 Critique & Rebuttal — Debater A",
          round: 2,
          debaterSlot: 1,
          status: "completed",
          family: "anthropic",
          attempts: 1,
        },
        {
          workerId: "debate-r2-d2",
          role: "reviewer",
          title: "Round 2 Critique & Rebuttal — Debater B",
          round: 2,
          debaterSlot: 2,
          status: "completed",
          family: "openai",
          attempts: 1,
        },
      ],
      events: [],
    };
    const footer = formatDebateSwarmFooter(mockRecord).join("\n");
    expect(footer).toContain("2/2");
    expect(footer).toContain("R1: 2/2");
    expect(footer).toContain("R2: 2/2");
    expect(footer).toContain("anthropic");
    expect(footer).toContain("openai");

    const modelWorkers = buildDebateWorkersWithModels("Goal X", [
      "claude-opus-4-6",
      "gpt-6.3-astra",
    ]);
    expect(modelWorkers).toHaveLength(2);
    expect(modelWorkers[0]?.preferredModel).toBe("claude-opus-4-6");
    expect(modelWorkers[1]?.preferredModel).toBe("gpt-6.3-astra");
  });

  it("runs `headrace swarm run --mode debate --rounds 2 --dry-run` (text and --json)", async () => {
    const home = seedMultiFamilyHome();

    const textRes = await execCli(
      [
        "swarm",
        "run",
        "Design a distributed lock manager",
        "--mode",
        "debate",
        "--rounds",
        "2",
        "--dry-run",
        "--home",
        home,
      ],
      { nowMs: () => NOW },
    );
    expect(textRes.code).toBe(0);
    expect(textRes.out).toContain("SWARM DRY-RUN PLAN (debate");
    expect(textRes.out).toContain("debate-r1-d1");
    expect(textRes.out).toContain("debate-r2-d1");
    expect(textRes.out).toContain("synthesizer");

    const jsonRes = await execCli(
      [
        "swarm",
        "run",
        "Design a distributed lock manager",
        "--mode",
        "debate",
        "--rounds",
        "2",
        "--dry-run",
        "--json",
        "--home",
        home,
      ],
      { nowMs: () => NOW },
    );
    expect(jsonRes.code).toBe(0);
    const parsed = JSON.parse(jsonRes.out) as {
      dryRun: boolean;
      dryRunPlan: { topology: string; debateRounds: number; workers: Array<{ workerId: string }> };
      record: { results: Array<{ round?: number; debaterSlot?: number }> };
    };
    expect(parsed.dryRun).toBe(true);
    expect(parsed.dryRunPlan.topology).toBe("debate");
    expect(parsed.dryRunPlan.debateRounds).toBe(2);
    expect(parsed.dryRunPlan.workers.length).toBeGreaterThanOrEqual(4);
    expect(
      parsed.record.results.every((r) => r.round !== undefined && r.debaterSlot !== undefined),
    ).toBe(true);
  });

  it("maps `--models` onto debate seats across rounds and executes live debate via CLI", async () => {
    const home = seedMultiFamilyHome();
    const pool = createDemoPool(NOW);
    const m1 = pool[0]?.models[0] ?? "claude-opus-4-6";
    const m2 = pool[1]?.models[0] ?? "gpt-6.3-astra";

    const modelsDry = await execCli(
      [
        "swarm",
        "run",
        "Compare two consensus protocols",
        "--mode",
        "debate",
        "--rounds",
        "2",
        "--models",
        `${m1},${m2}`,
        "--dry-run",
        "--json",
        "--home",
        home,
      ],
      { nowMs: () => NOW },
    );
    expect(modelsDry.code).toBe(0);
    const dryParsed = JSON.parse(modelsDry.out) as {
      dryRunPlan: {
        workers: Array<{
          workerId: string;
          modelId?: string;
          round?: number;
          debaterSlot?: number;
        }>;
      };
    };
    expect(dryParsed.dryRunPlan.workers).toHaveLength(4);
    expect(dryParsed.dryRunPlan.workers.find((w) => w.workerId === "debate-r1-d1")?.modelId).toBe(
      m1,
    );
    expect(dryParsed.dryRunPlan.workers.find((w) => w.workerId === "debate-r1-d2")?.modelId).toBe(
      m2,
    );
    expect(dryParsed.dryRunPlan.workers.find((w) => w.workerId === "debate-r2-d1")?.modelId).toBe(
      m1,
    );
    expect(dryParsed.dryRunPlan.workers.find((w) => w.workerId === "debate-r2-d2")?.modelId).toBe(
      m2,
    );

    // Live mock CLI run formats debate lines & footer
    const liveRes = await execCli(
      [
        "swarm",
        "run",
        "Compare two consensus protocols",
        "--mode",
        "debate",
        "--rounds",
        "2",
        "--models",
        `${m1},${m2}`,
        "--home",
        home,
      ],
      { nowMs: () => NOW, adapters: makeMockAdapters() },
    );
    expect(liveRes.code).toBe(0);
    expect(liveRes.out).toContain("[R1]");
    expect(liveRes.out).toContain("[R2]");
    expect(liveRes.out).toContain("Debater A");
    expect(liveRes.out).toContain("Debater B");
    expect(liveRes.out).toContain("Debate Summary");
    expect(liveRes.out).toContain("Battle-Tested Consensus Answer from CLI Judge");
  });

  it("rejects invalid `--rounds 9` and rejects `--rounds 2` on `--mode fanout`", async () => {
    const home = seedMultiFamilyHome();

    const invalidRounds = await execCli(
      [
        "swarm",
        "run",
        "Invalid rounds test",
        "--mode",
        "debate",
        "--rounds",
        "9",
        "--dry-run",
        "--home",
        home,
      ],
      { nowMs: () => NOW },
    );
    expect(invalidRounds.code).toBe(1);
    expect(invalidRounds.err).toMatch(/between 1 and 4/i);

    const wrongMode = await execCli(
      [
        "swarm",
        "run",
        "Rounds on fanout test",
        "--mode",
        "fanout",
        "--rounds",
        "2",
        "--dry-run",
        "--home",
        home,
      ],
      { nowMs: () => NOW },
    );
    expect(wrongMode.code).toBe(1);
    expect(wrongMode.err).toMatch(/only supported with '--mode debate'/i);
  });
});
