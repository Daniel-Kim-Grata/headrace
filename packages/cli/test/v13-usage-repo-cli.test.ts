import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { LocalTelemetrySnapshot, RepoUsageBreakdown } from "@headrace/core";
import { afterEach, describe, expect, it } from "vitest";
import { type CliRuntimeDeps, runCli } from "../src/index.js";

const NOW = Date.parse("2026-12-29T18:00:00.000Z");
const tempDirs: string[] = [];

function makeTempDir(prefix = "headrace-v13-usage-repo-cli-"): string {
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

function makeCliTelemetrySnapshot(nowMs: number): LocalTelemetrySnapshot {
  const iso = (deltaMs: number) => new Date(nowMs + deltaMs).toISOString();
  const headraceRepo: RepoUsageBreakdown = {
    repo: "headrace",
    inputTokens: 20_000,
    outputTokens: 5_000,
    totalTokens: 25_000,
    estimatedCostUsd: 0.95,
    turns: 6,
    sessions: 3,
    activeSessions: 1,
    stalledSessions: 0,
    providers: ["anthropic", "openai"],
    topModels: ["claude-opus-4-6", "gpt-5.3-codex"],
    byProvider: [
      { provider: "anthropic", turns: 4, totalTokens: 15_000, estimatedCostUsd: 0.65 },
      { provider: "openai", turns: 2, totalTokens: 10_000, estimatedCostUsd: 0.3 },
    ],
    windowHours: 24,
  };
  const patientRepo: RepoUsageBreakdown = {
    repo: "patient-backend",
    inputTokens: 8_000,
    outputTokens: 2_000,
    totalTokens: 10_000,
    estimatedCostUsd: 0.35,
    turns: 2,
    sessions: 1,
    activeSessions: 0,
    stalledSessions: 1,
    providers: ["anthropic"],
    topModels: ["claude-sonnet-4-6"],
    byProvider: [{ provider: "anthropic", turns: 2, totalTokens: 10_000, estimatedCostUsd: 0.35 }],
    windowHours: 24,
  };
  const byRepo: RepoUsageBreakdown[] = [headraceRepo, patientRepo];

  return {
    capturedAt: iso(0),
    providers: [
      {
        provider: "anthropic",
        adapterKind: "claude_cli",
        accountId: "claude-code-primary",
        label: "Claude Code (Default)",
        installed: true,
        authenticated: true,
        models: ["claude-opus-4-6", "claude-sonnet-4-6"],
        windows: [],
        activeSessions: [
          {
            provider: "anthropic",
            accountLabel: "Claude Code (Default)",
            sessionId: "cl-active-1",
            cwd: "/Users/secretuser/headrace",
            model: "claude-opus-4-6",
            status: "running",
            updatedAt: iso(-30_000),
            source: "claude_sessions",
          },
        ],
        usage: [
          {
            provider: "anthropic",
            accountLabel: "Claude Code (Default)",
            model: "claude-opus-4-6",
            inputTokens: 12_000,
            outputTokens: 3_000,
            estimatedCostUsd: 0.65,
            turns: 4,
            windowHours: 24,
          },
          {
            provider: "anthropic",
            accountLabel: "Claude Code (Default)",
            model: "claude-sonnet-4-6",
            inputTokens: 8_000,
            outputTokens: 2_000,
            estimatedCostUsd: 0.35,
            turns: 2,
            windowHours: 24,
          },
        ],
        usageByRepo: [headraceRepo, patientRepo],
        advisories: [],
      },
      {
        provider: "openai",
        adapterKind: "codex_cli",
        accountId: "codex-host",
        label: "Codex (Host)",
        installed: true,
        authenticated: true,
        models: ["gpt-5.3-codex"],
        windows: [],
        activeSessions: [],
        usage: [
          {
            provider: "openai",
            accountLabel: "Codex (Host)",
            model: "gpt-5.3-codex",
            inputTokens: 8_000,
            outputTokens: 2_000,
            estimatedCostUsd: 0.3,
            turns: 2,
            windowHours: 24,
          },
        ],
        usageByRepo: [
          {
            repo: "headrace",
            inputTokens: 8_000,
            outputTokens: 2_000,
            totalTokens: 10_000,
            estimatedCostUsd: 0.3,
            turns: 2,
            sessions: 1,
            activeSessions: 0,
            stalledSessions: 0,
            providers: ["openai"],
            topModels: ["gpt-5.3-codex"],
            byProvider: [
              { provider: "openai", turns: 2, totalTokens: 10_000, estimatedCostUsd: 0.3 },
            ],
            windowHours: 24,
          },
        ],
        advisories: [],
      },
    ],
    activeSessions: [
      {
        provider: "anthropic",
        accountLabel: "Claude Code (Default)",
        sessionId: "cl-active-1",
        cwd: "/Users/secretuser/headrace",
        model: "claude-opus-4-6",
        status: "running",
        updatedAt: iso(-30_000),
        source: "claude_sessions",
      },
    ],
    stalledSessions: [
      {
        sessionId: "cl-stalled-1",
        tool: "claude",
        cwd: "/Users/secretuser/patient-backend",
        lastActivityAt: iso(-60_000),
        stopReason: "rate_limit_burst",
        detail: "Burst limit hit",
      },
    ],
    usageByModel: [
      {
        provider: "anthropic",
        accountLabel: "Claude Code (Default)",
        model: "claude-opus-4-6",
        inputTokens: 12_000,
        outputTokens: 3_000,
        estimatedCostUsd: 0.65,
        turns: 4,
        windowHours: 24,
      },
      {
        provider: "anthropic",
        accountLabel: "Claude Code (Default)",
        model: "claude-sonnet-4-6",
        inputTokens: 8_000,
        outputTokens: 2_000,
        estimatedCostUsd: 0.35,
        turns: 2,
        windowHours: 24,
      },
      {
        provider: "openai",
        accountLabel: "Codex (Host)",
        model: "gpt-5.3-codex",
        inputTokens: 8_000,
        outputTokens: 2_000,
        estimatedCostUsd: 0.3,
        turns: 2,
        windowHours: 24,
      },
    ],
    usageByRepo: byRepo,
    totalEstimatedCostUsd: 1.3,
    ollamaModels: [],
    ollamaLoadedModels: [],
    advisories: [],
  };
}

describe("v1.3.0 Pillar 3 — CLI headrace usage --by-repo & --repo", () => {
  it("renders full per-repo spend attribution table with --by-repo and compact summary by default", async () => {
    const home = makeTempDir();
    const deps: CliRuntimeDeps = {
      nowMs: () => NOW,
      collectLocalTelemetry: async () => makeCliTelemetrySnapshot(NOW),
    };

    // Detailed --by-repo view
    const detailed = await execCli(["usage", "--by-repo", "--home", home], deps);
    expect(detailed.code).toBe(0);
    expect(detailed.out).toContain("PER-REPO / WORKSPACE SPEND ATTRIBUTION");
    expect(detailed.out).toContain("REPO");
    expect(detailed.out).toContain("USD EQ.");
    expect(detailed.out).toContain("SHARE");
    expect(detailed.out).toContain("SESS (ACT/STL)");
    expect(detailed.out).toContain("headrace");
    expect(detailed.out).toContain("patient-backend");
    expect(detailed.out).toContain("$0.9500");
    expect(detailed.out).not.toContain("secretuser");

    // Default compact view (without --by-repo)
    const compact = await execCli(["usage", "--home", home], deps);
    expect(compact.code).toBe(0);
    expect(compact.out).toContain("TOP REPOS / WORKSPACES BY SPEND");
    expect(compact.out).toContain("headrace");
    expect(compact.out).not.toContain("secretuser");
  });

  it("filters by --repo headrace and emits structured byRepo JSON with --by-repo --json", async () => {
    const home = makeTempDir();
    const deps: CliRuntimeDeps = {
      nowMs: () => NOW,
      collectLocalTelemetry: async () => makeCliTelemetrySnapshot(NOW),
    };

    // Text filtered by --repo headrace
    const filteredText = await execCli(["usage", "--repo", "headrace", "--home", home], deps);
    expect(filteredText.code).toBe(0);
    expect(filteredText.out).toContain("PER-REPO / WORKSPACE SPEND ATTRIBUTION");
    expect(filteredText.out).toContain("headrace");
    expect(filteredText.out).not.toContain("patient-backend");

    // JSON with --by-repo --json
    const jsonAll = await execCli(["usage", "--by-repo", "--json", "--home", home], deps);
    expect(jsonAll.code).toBe(0);
    const parsedAll = JSON.parse(jsonAll.out) as { byRepo: RepoUsageBreakdown[] };
    expect(parsedAll.byRepo.map((r) => r.repo)).toEqual(["headrace", "patient-backend"]);
    expect(parsedAll.byRepo[0]?.estimatedCostUsd).toBe(0.95);
    expect(parsedAll.byRepo[0]?.activeSessions).toBe(1);
    expect(parsedAll.byRepo[1]?.stalledSessions).toBe(1);

    // JSON with --repo headrace --provider openai --json
    const jsonFiltered = await execCli(
      [
        "usage",
        "--by-repo",
        "--repo",
        "headrace",
        "--provider",
        "openai",
        "--json",
        "--home",
        home,
      ],
      deps,
    );
    expect(jsonFiltered.code).toBe(0);
    const parsedFiltered = JSON.parse(jsonFiltered.out) as {
      repoFilter?: string;
      byRepo: RepoUsageBreakdown[];
    };
    expect(parsedFiltered.repoFilter).toBe("headrace");
    expect(parsedFiltered.byRepo).toHaveLength(1);
    expect(parsedFiltered.byRepo[0]?.repo).toBe("headrace");
    expect(parsedFiltered.byRepo[0]?.providers).toEqual(["openai"]);
    expect(parsedFiltered.byRepo[0]?.estimatedCostUsd).toBe(0.3);
    expect(parsedFiltered.byRepo[0]?.topModels).toEqual(["gpt-5.3-codex"]);
    expect(parsedFiltered.byRepo[0]?.topModels).not.toContain("claude-opus-5-5-high");

    // Verify --provider antigravity preserves antigravity stalled sessions
    const snapWithAgyStall = makeCliTelemetrySnapshot(NOW);
    snapWithAgyStall.stalledSessions.push({
      tool: "antigravity",
      sessionId: "agy-stall-1",
      cwd: "/Users/testuser/headrace",
      stopReason: "rate_limit_burst",
      detail: "Antigravity burst 429",
      updatedAt: new Date(NOW - 30_000).toISOString(),
    });
    const agyJson = await execCli(
      ["usage", "--by-repo", "--provider", "antigravity", "--json", "--home", home],
      { nowMs: () => NOW, collectLocalTelemetry: async () => snapWithAgyStall },
    );
    expect(agyJson.code).toBe(0);
    const parsedAgy = JSON.parse(agyJson.out) as {
      stalledSessions: Array<{ tool: string }>;
      byRepo: RepoUsageBreakdown[];
    };
    expect(parsedAgy.stalledSessions).toHaveLength(1);
    expect(parsedAgy.stalledSessions[0]?.tool).toBe("antigravity");
    expect(parsedAgy.byRepo[0]?.stalledSessions).toBe(1);
  });

  it("rejects unsafe --repo paths, traversal, emails, and prototype keys with exit code 1", async () => {
    const home = makeTempDir();
    const deps: CliRuntimeDeps = {
      nowMs: () => NOW,
      collectLocalTelemetry: async () => makeCliTelemetrySnapshot(NOW),
    };

    for (const badRepo of [
      "/Users/foo/bar",
      "../etc",
      "alice@example.com",
      "__proto__",
      "d8bb072f-b0c3-4a91-9d5c-4aaa45c4e733",
    ]) {
      const res = await execCli(["usage", "--repo", badRepo, "--home", home], deps);
      expect(res.code).toBe(1);
      expect(res.err).toMatch(/invalid repo filter/i);
    }
  });
});
