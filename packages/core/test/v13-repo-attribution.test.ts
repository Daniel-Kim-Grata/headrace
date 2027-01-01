import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  type ActiveSessionRecord,
  type ExecFileFn,
  type FetchFn,
  type RepoUsageBreakdown,
  type StalledSessionRecord,
  UNKNOWN_REPO_NAME,
  buildUsageReportPayload,
  collectLocalTelemetry,
  computePoolRunwayReport,
  extractSafeRepoName,
  extractSafeRepoNameFromClaudeProjectDir,
  formatRepoUsageSection,
  mergeRepoUsageBreakdowns,
  parseSafeRepoFilter,
  sanitizeSafeRepoName,
} from "../src/index.js";

const NOW = Date.parse("2026-12-29T18:00:00.000Z");
const HOUR_MS = 3_600_000;

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFileDeep(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("v1.3.0 Pillar 3 — repoAttribution zero-PII sanitizers & extractors", () => {
  it("sanitizeSafeRepoName validates safe slugs and rejects PII, UUIDs, hashes, secrets, and prototype keys", () => {
    expect(sanitizeSafeRepoName("headrace")).toBe("headrace");
    expect(sanitizeSafeRepoName("  patient-backend  ")).toBe("patient-backend");
    expect(sanitizeSafeRepoName("my_app.v2")).toBe("my_app.v2");
    expect(sanitizeSafeRepoName("~home")).toBe("~home");
    expect(sanitizeSafeRepoName("z".repeat(64))).toBe("z".repeat(64));

    const rejected: unknown[] = [
      undefined,
      null,
      42,
      {},
      "",
      "   ",
      ".",
      "..",
      "foo..bar",
      ".hidden",
      "-leading-dash",
      "__proto__",
      "constructor",
      "prototype",
      "a".repeat(65),
      "with space",
      "a/b",
      "a\\b",
      "alice@example.com",
      "user+tag@corp.co",
      "d8bb072f-b0c3-4a91-9d5c-4aaa45c4e733",
      "0123456789abcdef0123456789abcdef",
      "a".repeat(64),
      "f".repeat(64),
      "sk-proj-1234567890abcdefghijklmnop",
      "sk-ant-api03-1234567890abcdef",
      "ghp_1234567890abcdefghijklmnopqrstuv",
      "AIzaSyAbCdEfGhIjKlMnOpQrStUvWxYz",
      "AKIAIOSFODNN7EXAMPLE",
      "xoxb-1234567890-abcdef123456",
      "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.sig",
    ];
    for (const bad of rejected) {
      expect(sanitizeSafeRepoName(bad)).toBe(UNKNOWN_REPO_NAME);
    }
  });

  it("parseSafeRepoFilter accepts safe repo basenames and throws clear errors on unsafe inputs", () => {
    expect(parseSafeRepoFilter("headrace")).toBe("headrace");
    expect(parseSafeRepoFilter("  patient-backend  ")).toBe("patient-backend");
    expect(parseSafeRepoFilter("~home")).toBe("~home");

    for (const bad of [
      "",
      "   ",
      ".",
      "..",
      "../etc",
      "foo..bar",
      "/Users/alice/headrace",
      "C:\\Users\\alice\\headrace",
      "alice@example.com",
      "__proto__",
      "constructor",
      "prototype",
      "d8bb072f-b0c3-4a91-9d5c-4aaa45c4e733",
      "0123456789abcdef0123456789abcdef",
      "sk-proj-1234567890abcdefghij",
      "ghp_1234567890abcdefghij",
      "AIzaSyTest1234567890",
      "repo with spaces",
      "<script>",
      "x".repeat(65),
    ]) {
      expect(() => parseSafeRepoFilter(bad)).toThrow(/invalid repo filter/i);
    }
  });

  it("extractSafeRepoName handles POSIX, Windows, file:// URIs, git worktrees, home dirs, temp roots, and brain UUIDs", () => {
    // POSIX & Windows standard repos
    expect(extractSafeRepoName("/Users/secretuser/patient-backend", "/Users/secretuser")).toBe(
      "patient-backend",
    );
    expect(extractSafeRepoName("/home/ciuser/repos/headrace/", "/home/ciuser")).toBe("headrace");
    expect(extractSafeRepoName("C:\\Users\\alice\\projects\\deckline\\")).toBe("deckline");
    expect(extractSafeRepoName("D:\\work\\rivercraft")).toBe("rivercraft");

    // file:// URIs (POSIX, localhost, Windows, percent-encoded)
    expect(extractSafeRepoName("file:///Users/secretuser/projects/headrace")).toBe("headrace");
    expect(extractSafeRepoName("file://localhost/Users/secretuser/nura")).toBe("nura");
    expect(extractSafeRepoName("file:///C:/Users/alice/repos/deckline")).toBe("deckline");
    expect(extractSafeRepoName("file:///C%3A/Users/alice/repos/rivercraft")).toBe("rivercraft");
    expect(extractSafeRepoName("file:///Users/secretuser")).toBe("~home");
    expect(extractSafeRepoName("file:///Users/secretuser/my%20repo")).toBe(UNKNOWN_REPO_NAME);

    // Home directory redaction (never exposes OS username!)
    expect(extractSafeRepoName("/Users/secretuser", "/Users/secretuser")).toBe("~home");
    expect(extractSafeRepoName("/Users/secretuser/", "/Users/secretuser")).toBe("~home");
    expect(extractSafeRepoName("/Users/otheruser", "/Users/secretuser")).toBe("~home");
    expect(extractSafeRepoName("/home/ubuntu")).toBe("~home");
    expect(extractSafeRepoName("C:\\Users\\alice")).toBe("~home");
    expect(
      extractSafeRepoName("/var/folders/ab/cd/T/custom-home", "/var/folders/ab/cd/T/custom-home"),
    ).toBe("~home");
    expect(
      extractSafeRepoName(
        "/var/folders/ab/cd/T/custom-home/my-app",
        "/var/folders/ab/cd/T/custom-home",
      ),
    ).toBe("my-app");

    // System & temp roots -> unknown
    for (const sysRoot of [
      "/",
      "/tmp",
      "/private/tmp",
      "/var",
      "/var/folders/ab/cdef1234/T",
      "/var/folders/ab/cdef1234/T/scratch-xyz",
      "/private/var/folders/ab/cdef1234/T/foo",
      "/usr",
      "/etc",
      "/opt",
      "C:/",
      "C:/Temp",
      "C:\\Temp",
    ]) {
      expect(extractSafeRepoName(sysRoot, "/Users/secretuser")).toBe(UNKNOWN_REPO_NAME);
    }

    // Git worktrees collapse to parent repo name
    expect(extractSafeRepoName("/Users/secretuser/headrace/.worktrees/feat-debate")).toBe(
      "headrace",
    );
    expect(
      extractSafeRepoName("/Users/secretuser/headrace/.worktrees/feat-debate/packages/core"),
    ).toBe("headrace");
    expect(extractSafeRepoName("/Users/secretuser/headrace/.git/worktrees/hotfix-1")).toBe(
      "headrace",
    );
    expect(extractSafeRepoName("/Users/secretuser/.agent-worktrees/headrace-pillar3")).toBe(
      "headrace-pillar3",
    );
    expect(extractSafeRepoName("/Users/secretuser/.worktrees/orphan")).toBe("~home");

    // Antigravity scratch & brain paths
    expect(extractSafeRepoName("/Users/secretuser/.gemini/antigravity/scratch/headrace")).toBe(
      "headrace",
    );
    expect(
      extractSafeRepoName(
        "/Users/secretuser/.gemini/antigravity/scratch/headrace/packages/gateway",
      ),
    ).toBe("headrace");
    expect(
      extractSafeRepoName(
        "/Users/secretuser/.gemini/antigravity/brain/d8bb072f-b0c3-4a91-9d5c-4aaa45c4e733",
      ),
    ).toBe(UNKNOWN_REPO_NAME);
    expect(
      extractSafeRepoName(
        "/Users/secretuser/.gemini/antigravity/brain/d8bb072f-b0c3-4a91-9d5c-4aaa45c4e733/scratch",
      ),
    ).toBe(UNKNOWN_REPO_NAME);
  });

  it("extractSafeRepoNameFromClaudeProjectDir strips encoded home & container prefixes without leaking OS username", () => {
    expect(extractSafeRepoNameFromClaudeProjectDir("my-repo", "/Users/secretuser")).toBe("my-repo");
    expect(extractSafeRepoNameFromClaudeProjectDir("-Users-secretuser", "/Users/secretuser")).toBe(
      "~home",
    );
    expect(extractSafeRepoNameFromClaudeProjectDir("-Users-otheruser", "/Users/secretuser")).toBe(
      "~home",
    );
    expect(extractSafeRepoNameFromClaudeProjectDir("-home-ubuntu")).toBe("~home");
    expect(extractSafeRepoNameFromClaudeProjectDir("C--Users-alice")).toBe("~home");

    expect(
      extractSafeRepoNameFromClaudeProjectDir(
        "-Users-secretuser--gemini-antigravity-scratch-headrace",
        "/Users/secretuser",
      ),
    ).toBe("headrace");
    expect(
      extractSafeRepoNameFromClaudeProjectDir(
        "-Users-secretuser-patient-backend",
        "/Users/secretuser",
      ),
    ).toBe("patient-backend");
    expect(
      extractSafeRepoNameFromClaudeProjectDir(
        "-Users-otheruser-Documents-repos-deckline",
        "/Users/secretuser",
      ),
    ).toBe("deckline");
    expect(
      extractSafeRepoNameFromClaudeProjectDir(
        "-Users-secretuser--agent-worktrees-headrace-pillar3",
        "/Users/secretuser",
      ),
    ).toBe("headrace-pillar3");
    expect(
      extractSafeRepoNameFromClaudeProjectDir(
        "-Users-secretuser-headrace--worktrees-feat-1",
        "/Users/secretuser",
      ),
    ).toBe("headrace");
    expect(
      extractSafeRepoNameFromClaudeProjectDir(
        "-Users-jane-doe-projects-rivercraft",
        "/Users/jane-doe",
      ),
    ).toBe("rivercraft");
    expect(
      extractSafeRepoNameFromClaudeProjectDir(
        "-Users-secretuser--gemini-antigravity-brain-d8bb072f-b0c3-4a91-9d5c-4aaa45c4e733",
        "/Users/secretuser",
      ),
    ).toBe(UNKNOWN_REPO_NAME);
    expect(
      extractSafeRepoNameFromClaudeProjectDir("-Users-secretuser-scratch", "/Users/secretuser"),
    ).toBe("scratch");
    expect(extractSafeRepoNameFromClaudeProjectDir("-tmp")).toBe(UNKNOWN_REPO_NAME);
    expect(extractSafeRepoNameFromClaudeProjectDir("-var-folders-ab-cd-T")).toBe(UNKNOWN_REPO_NAME);
  });
});

describe("v1.3.0 Pillar 3 — mergeRepoUsageBreakdowns & formatRepoUsageSection", () => {
  it("merges cross-provider rows, folds active/stalled sessions without double-counting, filters, and prevents prototype pollution", () => {
    const rows: RepoUsageBreakdown[] = [
      {
        repo: "headrace",
        inputTokens: 10_000,
        outputTokens: 2_000,
        cacheReadTokens: 4_000,
        totalTokens: 16_000,
        estimatedCostUsd: 0.45,
        turns: 3,
        sessions: 1,
        activeSessions: 1, // should NOT double-count when options.activeSessions is passed
        stalledSessions: 0,
        providers: ["anthropic"],
        topModels: ["claude-opus-4-6", "alice@example.com"],
        byProvider: [
          { provider: "anthropic", turns: 3, totalTokens: 16_000, estimatedCostUsd: 0.45 },
        ],
        windowHours: 24,
      },
      {
        repo: "headrace",
        inputTokens: 8_000,
        outputTokens: 1_500,
        thinkingTokens: 500,
        totalTokens: 10_000,
        estimatedCostUsd: 0.35,
        turns: 2,
        sessions: 2,
        activeSessions: 0,
        stalledSessions: 0,
        providers: ["openai"],
        topModels: ["gpt-5.3-codex", "gpt-5.4", "gpt-5-mini", "o3-pro", "extra-5th-model"],
        byProvider: [{ provider: "openai", turns: 2, totalTokens: 10_000, estimatedCostUsd: 0.35 }],
        windowHours: 24,
      },
      {
        repo: "patient-backend",
        inputTokens: 5_000,
        outputTokens: 1_000,
        totalTokens: 6_000,
        estimatedCostUsd: 0.9,
        turns: 4,
        sessions: 1,
        activeSessions: 0,
        stalledSessions: 0,
        providers: ["anthropic"],
        topModels: ["claude-sonnet-4-6"],
        byProvider: [
          { provider: "anthropic", turns: 4, totalTokens: 6_000, estimatedCostUsd: 0.9 },
        ],
        windowHours: 24,
      },
      {
        repo: "__proto__",
        inputTokens: 100,
        outputTokens: 50,
        totalTokens: 150,
        estimatedCostUsd: 0.01,
        turns: 1,
        sessions: 1,
        activeSessions: 0,
        stalledSessions: 0,
        providers: ["google"],
        topModels: ["gemini-2.5-pro"],
        byProvider: [{ provider: "google", turns: 1, totalTokens: 150, estimatedCostUsd: 0.01 }],
        windowHours: 24,
      },
    ];

    const activeSessions: ActiveSessionRecord[] = [
      {
        provider: "anthropic",
        accountLabel: "Claude Code (Default)",
        sessionId: "sess-1",
        cwd: "/Users/secretuser/headrace/.worktrees/feat-x",
        status: "running",
        updatedAt: new Date(NOW).toISOString(),
        source: "claude_sessions",
      },
      {
        provider: "openai",
        accountLabel: "Codex (Host)",
        sessionId: "sess-2",
        cwd: "/Users/secretuser/live-only-repo",
        model: "gpt-5.3-codex",
        status: "active",
        updatedAt: new Date(NOW).toISOString(),
        source: "codex_rollout",
      },
      {
        provider: "openai",
        accountLabel: "Codex (Host)",
        sessionId: "sess-no-cwd",
        status: "active",
        updatedAt: new Date(NOW).toISOString(),
        source: "codex_rollout",
      },
    ];

    const stalledSessions: StalledSessionRecord[] = [
      {
        sessionId: "stalled-1",
        tool: "claude",
        cwd: "/Users/secretuser/headrace",
        lastActivityAt: new Date(NOW).toISOString(),
        stopReason: "rate_limit_burst",
        detail: "429 hit",
      },
    ];

    const merged = mergeRepoUsageBreakdowns(rows, {
      activeSessions,
      stalledSessions,
      windowHours: 24,
      homeDir: "/Users/secretuser",
    });

    // Prototype untouched
    expect(({} as Record<string, unknown>).totalTokens).toBeUndefined();

    // Sorted by estimatedCostUsd DESC -> patient-backend ($0.90), headrace ($0.80), unknown ($0.01), live-only-repo ($0)
    expect(merged.map((r) => r.repo)).toEqual([
      "patient-backend",
      "headrace",
      "unknown",
      "live-only-repo",
    ]);

    const headrace = merged[1];
    expect(headrace?.estimatedCostUsd).toBe(0.8);
    expect(headrace?.totalTokens).toBe(26_000);
    expect(headrace?.turns).toBe(5);
    expect(headrace?.sessions).toBe(3);
    expect(headrace?.activeSessions).toBe(1); // recomputed cleanly, NOT 1+1=2!
    expect(headrace?.stalledSessions).toBe(1);
    expect(headrace?.providers).toEqual(["anthropic", "openai"]);
    expect((headrace?.topModels ?? []).length).toBeLessThanOrEqual(4);
    expect((headrace?.topModels ?? []).join(",")).not.toContain("alice@example.com");

    const liveOnly = merged[3];
    expect(liveOnly?.totalTokens).toBe(0);
    expect(liveOnly?.activeSessions).toBe(1);
    expect(liveOnly?.providers).toEqual(["openai"]);

    // Provider filter on ALREADY-MERGED rows narrows cleanly!
    const openaiOnly = mergeRepoUsageBreakdowns(merged, {
      activeSessions,
      stalledSessions,
      providerFilter: "openai",
      windowHours: 24,
      homeDir: "/Users/secretuser",
    });
    expect(openaiOnly.map((r) => r.repo)).toEqual(["headrace", "live-only-repo"]);
    expect(openaiOnly[0]?.estimatedCostUsd).toBe(0.35);
    expect(openaiOnly[0]?.totalTokens).toBe(10_000);
    expect(openaiOnly[0]?.turns).toBe(2);
    expect(openaiOnly[0]?.providers).toEqual(["openai"]);
    expect(openaiOnly[0]?.activeSessions).toBe(0); // active session on headrace was anthropic

    // Repo filter exact match
    const singleRepo = mergeRepoUsageBreakdowns(merged, {
      activeSessions,
      stalledSessions,
      repoFilter: "headrace",
      windowHours: 24,
      homeDir: "/Users/secretuser",
    });
    expect(singleRepo).toHaveLength(1);
    expect(singleRepo[0]?.repo).toBe("headrace");

    // Formatting modes
    expect(formatRepoUsageSection([], { detailed: false })).toEqual([]);
    expect(formatRepoUsageSection([], { detailed: true })).toEqual([
      "PER-REPO / WORKSPACE SPEND ATTRIBUTION",
      "  No workspace/repo spend recorded in this window.",
    ]);

    const compact = formatRepoUsageSection(merged, {
      detailed: false,
      windowHours: 24,
      maxRows: 2,
    });
    expect(compact.join("\n")).toContain("TOP REPOS / WORKSPACES BY SPEND");
    expect(compact.join("\n")).toContain("patient-backend");
    expect(compact.join("\n")).toContain("headrace");
    expect(compact.join("\n")).toContain("more repo(s)");

    const detailed = formatRepoUsageSection(merged, { detailed: true, windowHours: 24 });
    const detailedText = detailed.join("\n");
    expect(detailedText).toContain("PER-REPO / WORKSPACE SPEND ATTRIBUTION");
    expect(detailedText).toContain("REPO");
    expect(detailedText).toContain("USD EQ.");
    expect(detailedText).toContain("SHARE");
    expect(detailedText).toContain("TOKENS");
    expect(detailedText).toContain("TURNS");
    expect(detailedText).toContain("SESS (ACT/STL)");
    expect(detailedText).toContain("PROVIDERS");
    expect(detailedText).toContain("TOP MODELS");
    expect(detailedText).toContain("headrace");
    expect(detailedText).not.toContain("secretuser");
  });
});

describe("v1.3.0 Pillar 3 — liveTelemetry 4-provider repo attribution & zero-PII scan", () => {
  it("extracts per-repo usage across Claude, Codex, Antigravity, and Gemini CLI with zero username/path/hash leaks", async () => {
    const fakeHome = makeTempDir("headrace-v13-repo-home-");
    const secretUser = "supersecretuser99";

    // 1. Claude Code:
    //   a) Large >520 KiB session whose `cwd` appears ONLY in the 16 KiB head!
    const claudeHeadLine = JSON.stringify({
      type: "system",
      timestamp: new Date(NOW - 35 * 60_000).toISOString(),
      cwd: `/Users/${secretUser}/patient-backend`,
    });
    const claudePadLine = JSON.stringify({ type: "progress", text: "p".repeat(4000) });
    const claudePadding = Array.from({ length: 135 }, () => claudePadLine).join("\n");
    const claudeTailTurn = [
      JSON.stringify({
        type: "assistant",
        timestamp: new Date(NOW - 20 * 60_000).toISOString(),
        requestId: "req_pb_1",
        message: {
          id: "msg_pb_1",
          model: "claude-opus-4-6",
          usage: { input_tokens: 1_000, output_tokens: 500, cache_read_input_tokens: 2_000 },
        },
      }),
      JSON.stringify({
        type: "cost-state",
        timestamp: new Date(NOW - 19 * 60_000).toISOString(),
        totalCostUSD: 0.42,
        modelUsage: {
          "claude-opus-4-6": {
            inputTokens: 1_000,
            outputTokens: 500,
            cacheReadInputTokens: 2_000,
            costUSD: 0.42,
          },
        },
      }),
    ].join("\n");
    writeFileDeep(
      path.join(fakeHome, ".claude/projects/opaque-fallback-dir/session-big.jsonl"),
      `${claudeHeadLine}\n${claudePadding}\n${claudeTailTurn}\n`,
    );

    //   b) Claude session WITHOUT `cwd` in JSONL inside encoded project dir -> extracts "headrace"
    writeFileDeep(
      path.join(
        fakeHome,
        `.claude/projects/-Users-${secretUser}--gemini-antigravity-scratch-headrace/session-encoded.jsonl`,
      ),
      `${JSON.stringify({
        type: "assistant",
        timestamp: new Date(NOW - 15 * 60_000).toISOString(),
        requestId: "req_hr_1",
        message: {
          id: "msg_hr_1",
          model: "claude-sonnet-4-6",
          usage: { input_tokens: 4_000, output_tokens: 1_000 },
        },
      })}\n`,
    );

    //   c) Claude session at homeDir itself -> attributed to "~home"
    writeFileDeep(
      path.join(fakeHome, `.claude/projects/-Users-${secretUser}/session-home.jsonl`),
      `${JSON.stringify({
        type: "assistant",
        timestamp: new Date(NOW - 12 * 60_000).toISOString(),
        cwd: `/Users/${secretUser}`,
        requestId: "req_home_1",
        message: {
          id: "msg_home_1",
          model: "claude-haiku-4-5",
          usage: { input_tokens: 500, output_tokens: 200 },
        },
      })}\n`,
    );

    //   d) Active Claude session in headrace
    writeFileDeep(
      path.join(fakeHome, ".claude/sessions/5151.json"),
      JSON.stringify({
        pid: 5151,
        sessionId: "claude-live-hr",
        cwd: `/Users/${secretUser}/headrace`,
        model: "claude-opus-4-6",
        status: "running",
        updatedAt: NOW - 30_000,
      }),
    );

    // 2. OpenAI Codex:
    //   a) Rollout with worktree cwd -> collapses into "headrace"
    writeFileDeep(
      path.join(fakeHome, ".codex/sessions/2026/12/29/rollout-hr.jsonl"),
      `${[
        JSON.stringify({
          timestamp: new Date(NOW - 10 * 60_000).toISOString(),
          type: "session_meta",
          payload: {
            id: "codex-hr-1",
            cwd: `/Users/${secretUser}/headrace/.worktrees/v13-pillar3`,
            model: "gpt-5.3-codex",
          },
        }),
        JSON.stringify({
          timestamp: new Date(NOW - 9 * 60_000).toISOString(),
          type: "token_usage_record",
          payload: {
            model: "gpt-5.3-codex",
            response_id: "resp_hr_1",
            usage: { input_tokens: 6_000, output_tokens: 1_200, cached_input_tokens: 1_000 },
          },
        }),
      ].join("\n")}\n`,
    );

    //   b) Rollout where cwd appears ONLY in turn_context.payload.cwd -> "patient-backend"
    writeFileDeep(
      path.join(fakeHome, ".codex/sessions/2026/12/29/rollout-pb.jsonl"),
      `${[
        JSON.stringify({
          timestamp: new Date(NOW - 25 * 60_000).toISOString(),
          type: "turn_context",
          payload: {
            cwd: `/Users/${secretUser}/patient-backend`,
            model: "gpt-5.4",
          },
        }),
        JSON.stringify({
          timestamp: new Date(NOW - 24 * 60_000).toISOString(),
          type: "token_usage_record",
          payload: {
            model: "gpt-5.4",
            response_id: "resp_pb_1",
            usage: { input_tokens: 2_000, output_tokens: 400 },
          },
        }),
      ].join("\n")}\n`,
    );

    // 3. Antigravity:
    //   a) Transcript with file:// workspace_uri -> merges into "headrace"
    writeFileDeep(
      path.join(
        fakeHome,
        ".gemini/antigravity/brain/conv-hr/.system_generated/logs/transcript.jsonl",
      ),
      `${[
        JSON.stringify({
          type: "SESSION_META",
          workspace_uri: `file:///Users/${secretUser}/headrace`,
        }),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          created_at: new Date(NOW - 2 * 60_000).toISOString(),
          model: "gemini-2.5-pro",
          input_tokens: 12_000,
          output_tokens: 1_500,
        }),
      ].join("\n")}\n`,
    );

    //   b) Transcript with metadata.json workspacePath -> "deckline"
    writeFileDeep(
      path.join(fakeHome, ".gemini/antigravity/brain/conv-deckline/metadata.json"),
      JSON.stringify({ workspacePath: `/Users/${secretUser}/projects/deckline` }),
    );
    writeFileDeep(
      path.join(
        fakeHome,
        ".gemini/antigravity/brain/conv-deckline/.system_generated/logs/transcript.jsonl",
      ),
      `${JSON.stringify({
        type: "PLANNER_RESPONSE",
        created_at: new Date(NOW - 45 * 60_000).toISOString(),
        model: "gemini-2.5-pro",
        input_tokens: 5_000,
        output_tokens: 800,
      })}\n`,
    );

    //   c) Transcript whose cwd is a brain UUID scratch folder -> "unknown" (never leaks UUID!)
    const brainUuid = "d8bb072f-b0c3-4a91-9d5c-4aaa45c4e733";
    writeFileDeep(
      path.join(
        fakeHome,
        `.gemini/antigravity/brain/${brainUuid}/.system_generated/logs/transcript.jsonl`,
      ),
      `${JSON.stringify({
        type: "PLANNER_RESPONSE",
        created_at: new Date(NOW - 50 * 60_000).toISOString(),
        cwd: `/Users/${secretUser}/.gemini/antigravity/brain/${brainUuid}/scratch`,
        model: "gemini-2.5-flash",
        input_tokens: 1_000,
        output_tokens: 100,
      })}\n`,
    );

    //   d) Symlinked metadata.json must be rejected (O_NOFOLLOW + root containment)
    const outsideDir = makeTempDir("headrace-v13-outside-");
    const outsideMeta = path.join(outsideDir, "meta.json");
    fs.writeFileSync(
      outsideMeta,
      JSON.stringify({ workspacePath: "/Users/evil/symlinked-repo" }),
      "utf8",
    );
    const symlinkConvDir = path.join(fakeHome, ".gemini/antigravity/brain/conv-symlink");
    writeFileDeep(
      path.join(symlinkConvDir, ".system_generated/logs/transcript.jsonl"),
      `${JSON.stringify({
        type: "PLANNER_RESPONSE",
        created_at: new Date(NOW - 55 * 60_000).toISOString(),
        model: "gemini-2.5-flash",
        input_tokens: 400,
        output_tokens: 50,
      })}\n`,
    );
    fs.symlinkSync(outsideMeta, path.join(symlinkConvDir, "metadata.json"));

    // 4. Gemini CLI:
    //   a) 64-char SHA256 dir WITH workspacePath -> "rivercraft"
    const sha64 = "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90";
    writeFileDeep(
      path.join(fakeHome, `.gemini/tmp/${sha64}/chats/session-rc.json`),
      JSON.stringify({
        sessionId: "gem-rc-1",
        workspacePath: `/Users/${secretUser}/rivercraft`,
        lastUpdated: new Date(NOW - 30 * 60_000).toISOString(),
        messages: [
          {
            timestamp: new Date(NOW - 30 * 60_000).toISOString(),
            model: "gemini-2.5-pro",
            tokens: { input: 3_000, output: 600 },
          },
        ],
      }),
    );

    //   b) 64-char SHA256 dir WITHOUT cwd -> "unknown" (never leaks 64-char hash!)
    const sha64NoCwd = "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210";
    writeFileDeep(
      path.join(fakeHome, `.gemini/tmp/${sha64NoCwd}/chats/session-anon.json`),
      JSON.stringify({
        sessionId: "gem-anon-1",
        lastUpdated: new Date(NOW - 40 * 60_000).toISOString(),
        messages: [
          {
            timestamp: new Date(NOW - 40 * 60_000).toISOString(),
            model: "gemini-2.5-flash",
            tokens: { input: 800, output: 200 },
          },
        ],
      }),
    );

    //   c) Readable subdir name WITHOUT cwd -> "my-gemini-app"
    writeFileDeep(
      path.join(fakeHome, ".gemini/tmp/my-gemini-app/chats/session-app.json"),
      JSON.stringify({
        sessionId: "gem-app-1",
        lastUpdated: new Date(NOW - 35 * 60_000).toISOString(),
        messages: [
          {
            timestamp: new Date(NOW - 35 * 60_000).toISOString(),
            model: "gemini-2.5-pro",
            tokens: { input: 1_500, output: 300 },
          },
        ],
      }),
    );

    const mockExecFile: ExecFileFn = async (cmd, args) => {
      if (cmd === "agy" && args[0] === "usage") {
        return { stdout: JSON.stringify({ status: "SUCCESS", groups: [] }), stderr: "" };
      }
      if (cmd === "agy" && args[0] === "models") {
        return { stdout: "gemini-2.5-pro\ngemini-2.5-flash\n", stderr: "" };
      }
      if (cmd === "claude" && args[0] === "auth") {
        return { stdout: JSON.stringify({ loggedIn: true, subscriptionType: "max" }), stderr: "" };
      }
      if (cmd === "codex" || cmd === "gemini") {
        return { stdout: "1.0.0\n", stderr: "" };
      }
      const err = new Error(`ENOENT ${cmd}`) as NodeJS.ErrnoException;
      err.code = "ENOENT";
      throw err;
    };

    const mockFetch: FetchFn = async () => ({
      ok: false,
      status: 503,
      json: async () => ({}),
      text: async () => "",
    });

    const snapshot = await collectLocalTelemetry({
      homeDir: fakeHome,
      nowMs: NOW,
      windowHours: 24,
      execFile: mockExecFile,
      fetch: mockFetch,
      isPidAlive: (pid) => pid === 5151,
    });

    // usageByModel remains intact
    expect(snapshot.usageByModel.length).toBeGreaterThanOrEqual(4);

    // Every provider exposes usageByRepo
    for (const p of snapshot.providers) {
      expect(Array.isArray(p.usageByRepo)).toBe(true);
    }

    const byRepo = snapshot.usageByRepo ?? [];
    const repoMap = new Map(byRepo.map((r) => [r.repo, r]));

    // Cross-provider merged `headrace` (Claude + Codex + Antigravity!)
    const headrace = repoMap.get("headrace");
    expect(headrace).toBeDefined();
    expect(headrace?.providers).toEqual(["anthropic", "antigravity", "openai"]);
    expect(headrace?.turns).toBe(3);
    expect(headrace?.sessions).toBe(3);
    expect(headrace?.activeSessions).toBe(3); // Claude PID 5151 + active Codex rollout + active Antigravity conv
    expect(headrace?.byProvider.map((b) => b.provider).sort()).toEqual([
      "anthropic",
      "antigravity",
      "openai",
    ]);

    // `patient-backend` merged from Claude >512KiB head cwd + Codex turn_context.cwd
    const pb = repoMap.get("patient-backend");
    expect(pb).toBeDefined();
    expect(pb?.providers).toEqual(["anthropic", "openai"]);
    expect(pb?.turns).toBe(2);
    expect(pb?.estimatedCostUsd).toBeGreaterThanOrEqual(0.42);

    // `deckline` from Antigravity metadata.json
    expect(repoMap.get("deckline")?.providers).toEqual(["antigravity"]);

    // `rivercraft` & `my-gemini-app` from Gemini CLI
    expect(repoMap.get("rivercraft")?.providers).toEqual(["google"]);
    expect(repoMap.get("my-gemini-app")?.providers).toEqual(["google"]);

    // `~home` from Claude homeDir session
    expect(repoMap.get("~home")?.providers).toEqual(["anthropic"]);

    // `unknown` from Antigravity brain UUID + Gemini 64-char hex dir
    expect(repoMap.get("unknown")?.providers).toEqual(["antigravity", "google"]);

    // STRICT ZERO-PII / ZERO-RAW-PATH CHECK across all repo attribution outputs!
    const serializedRepos = JSON.stringify({
      top: snapshot.usageByRepo,
      perProvider: snapshot.providers.map((p) => p.usageByRepo),
    });
    expect(serializedRepos).not.toContain(secretUser);
    expect(serializedRepos).not.toContain(fakeHome);
    expect(serializedRepos).not.toContain("/Users/");
    expect(serializedRepos).not.toContain("file://");
    expect(serializedRepos).not.toContain(brainUuid);
    expect(serializedRepos).not.toContain(sha64);
    expect(serializedRepos).not.toContain(sha64NoCwd);
    expect(serializedRepos).not.toContain("symlinked-repo");

    // Also verify buildUsageReportPayload populates byRepo accurately and respects provider/repo filters
    const runway = computePoolRunwayReport({
      accounts: [],
      telemetry: snapshot,
      windowHours: 24,
      nowMs: NOW,
    });
    const emptySavings = {
      capturedAt: new Date(NOW).toISOString(),
      entryCount: 0,
      rescuedRequestCount: 0,
      totalTokens: 0,
      rescuedTokens: 0,
      estimatedAvoidedPaygUsd: 0,
      estimatedRescuedSpilloverUsd: 0,
      byAccount: [],
    };
    const payloadAll = buildUsageReportPayload({
      safeTelemetry: snapshot,
      savings: emptySavings,
      runway,
      windowHours: 24,
    });
    expect(payloadAll.byRepo.length).toBe(byRepo.length);
    expect(payloadAll.byRepo.find((r) => r.repo === "headrace")?.activeSessions).toBe(3);

    const payloadFiltered = buildUsageReportPayload({
      safeTelemetry: snapshot,
      savings: emptySavings,
      runway,
      windowHours: 24,
      providerFilter: "openai",
      repoFilter: "headrace",
    });
    expect(payloadFiltered.byRepo).toHaveLength(1);
    expect(payloadFiltered.byRepo[0]?.repo).toBe("headrace");
    expect(payloadFiltered.byRepo[0]?.providers).toEqual(["openai"]);
    expect(payloadFiltered.byRepo[0]?.turns).toBe(1);
    expect(payloadFiltered.byRepo[0]?.topModels).toEqual(["gpt-5.3-codex"]);
  });

  it("closes Wave 26 security & filter edge cases: Gemini $HOME subdir, Claude underscore/space usernames, file:// host authority, ~username, oversized metadata.json, and multi-provider topModels filtering", async () => {
    // 1. Non-localhost file:// URI authority & ~username home redaction
    expect(extractSafeRepoName("file://macbook.local/Users/danielkim")).toBe("~home");
    expect(extractSafeRepoName("file://macbook.local/Users/danielkim/headrace")).toBe("headrace");
    expect(extractSafeRepoName("~danielkim")).toBe("~home");
    expect(sanitizeSafeRepoName("~danielkim")).toBe("unknown");
    expect(sanitizeSafeRepoName("~home")).toBe("~home");
    expect(() => parseSafeRepoFilter("~danielkim")).toThrow(/invalid repo filter/i);

    // 2. Claude Code project dir with underscores or spaces in OS username
    expect(extractSafeRepoNameFromClaudeProjectDir("-Users-john-doe", "/Users/john_doe")).toBe(
      "~home",
    );
    expect(
      extractSafeRepoNameFromClaudeProjectDir("-Users-john-doe-patient-backend", "/Users/john_doe"),
    ).toBe("patient-backend");
    expect(
      extractSafeRepoNameFromClaudeProjectDir("C--Users-John-Doe", "C:\\Users\\John Doe"),
    ).toBe("~home");
    expect(
      extractSafeRepoNameFromClaudeProjectDir("C--Users-John-Doe-my-app", "C:\\Users\\John Doe"),
    ).toBe("my-app");

    // 3. Multi-provider mergeRepoUsageBreakdowns providerFilter does NOT contaminate topModels
    const mergedRow: RepoUsageBreakdown = {
      repo: "headrace",
      inputTokens: 3000,
      outputTokens: 1000,
      totalTokens: 4000,
      estimatedCostUsd: 1.0,
      turns: 4,
      sessions: 2,
      activeSessions: 0,
      stalledSessions: 0,
      providers: ["anthropic", "openai"],
      topModels: ["claude-opus-4-6", "gpt-5.3-codex"],
      byProvider: [
        {
          provider: "anthropic",
          turns: 2,
          totalTokens: 2000,
          estimatedCostUsd: 0.7,
        },
        {
          provider: "openai",
          turns: 2,
          totalTokens: 2000,
          estimatedCostUsd: 0.3,
        },
      ],
    };
    const filteredOpenAi = mergeRepoUsageBreakdowns([mergedRow], {
      providerFilter: "openai",
    });
    expect(filteredOpenAi).toHaveLength(1);
    expect(filteredOpenAi[0]?.providers).toEqual(["openai"]);
    expect(filteredOpenAi[0]?.topModels).toEqual(["gpt-5.3-codex"]);
    expect(filteredOpenAi[0]?.topModels).not.toContain("claude-opus-4-6");

    // 4. Gemini CLI run from $HOME (no cwd in session JSON) maps to ~home, never leaking OS username;
    //    Antigravity metadata.json > 16 KiB cap is ignored safely.
    const tmpRoot = makeTempDir("headrace-v13-edge-");
    const secretUser = "alice_secret_user";
    const fakeHome = path.join(tmpRoot, "Users", secretUser);
    const geminiHomeChats = path.join(fakeHome, ".gemini", "tmp", secretUser, "chats");
    fs.mkdirSync(geminiHomeChats, { recursive: true });
    fs.writeFileSync(
      path.join(geminiHomeChats, "session-home.json"),
      JSON.stringify({
        sessionId: "gem-home-1",
        lastUpdated: new Date(NOW - 30_000).toISOString(),
        model: "gemini-2.5-pro",
        messages: [
          {
            timestamp: new Date(NOW - 30_000).toISOString(),
            model: "gemini-2.5-pro",
            tokens: { input: 500, output: 200 },
          },
        ],
      }),
      "utf8",
    );

    const bigBrainDir = path.join(
      fakeHome,
      ".gemini",
      "antigravity",
      "brain",
      "99999999-aaaa-4bbb-8ccc-dddddddddddd",
    );
    fs.mkdirSync(path.join(bigBrainDir, ".system_generated", "logs"), { recursive: true });
    // > 16 KiB metadata.json must be rejected by bounded read cap
    fs.writeFileSync(
      path.join(bigBrainDir, "metadata.json"),
      JSON.stringify({
        cwd: `/Users/${secretUser}/oversized-meta-repo`,
        pad: "x".repeat(20_000),
      }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(bigBrainDir, ".system_generated", "logs", "transcript.jsonl"),
      `${JSON.stringify({
        type: "PLANNER_RESPONSE",
        timestamp: new Date(NOW - 20_000).toISOString(),
        model: "gemini-4-neon-xhigh",
        input_tokens: 400,
        output_tokens: 100,
      })}\n`,
      "utf8",
    );

    const mockExecFileEdge: ExecFileFn = async (cmd, args) => {
      if (cmd === "agy" && args[0] === "usage") {
        return { stdout: JSON.stringify({ status: "SUCCESS", groups: [] }), stderr: "" };
      }
      if (cmd === "agy" && args[0] === "models") {
        return { stdout: "gemini-4-neon-xhigh\n", stderr: "" };
      }
      const err = new Error(`ENOENT ${cmd}`) as NodeJS.ErrnoException;
      err.code = "ENOENT";
      throw err;
    };
    const mockFetchEdge: FetchFn = async () => ({
      ok: false,
      status: 503,
      json: async () => ({}),
      text: async () => "",
    });

    const snap = await collectLocalTelemetry({
      homeDir: fakeHome,
      nowMs: NOW,
      windowHours: 24,
      execFile: mockExecFileEdge,
      fetch: mockFetchEdge,
    });

    const gemProvider = snap.providers.find((p) => p.provider === "google");
    expect(gemProvider?.usageByRepo?.some((r) => r.repo === "~home")).toBe(true);
    const agyProvider1 = snap.providers.find((p) => p.provider === "antigravity");
    const agyUnknown1 = agyProvider1?.usageByRepo?.find((r) => r.repo === "unknown");
    expect(agyUnknown1).toBeDefined();
    expect(agyUnknown1?.totalTokens).toBe(500);
    expect(agyUnknown1?.turns).toBe(1);
    const snapJson = JSON.stringify(snap.usageByRepo);
    expect(snapJson).not.toContain(secretUser);
    expect(snapJson).not.toContain("oversized-meta-repo");

    // 5. Wave 26B/26C security edge cases: dot-segment traversal, macOS APFS Data volume, WSL UNC + file:// + /mnt/<drive> homes, and in-home metadata.json O_NOFOLLOW symlink
    expect(extractSafeRepoName("/Users/danielkim/headrace/..")).toBe("~home");
    expect(extractSafeRepoName("/Users/danielkim/../danielkim")).toBe("~home");
    expect(extractSafeRepoName("/System/Volumes/Data/Users/danielkim")).toBe("~home");
    expect(extractSafeRepoName("/foo/../System/Volumes/Data/Users/danielkim")).toBe("~home");
    expect(extractSafeRepoName("/System/Volumes/Data/Users/danielkim/headrace")).toBe("headrace");
    expect(extractSafeRepoName("/private/var/root")).toBe("~home");
    expect(extractSafeRepoName("\\\\wsl$\\Ubuntu\\home\\danielkim")).toBe("~home");
    expect(extractSafeRepoName("\\\\wsl.localhost\\Ubuntu-24.04\\home\\danielkim\\headrace")).toBe(
      "headrace",
    );
    expect(extractSafeRepoName("file://wsl.localhost/Ubuntu/home/alice")).toBe("~home");
    expect(extractSafeRepoName("file://wsl%24/Ubuntu/home/alice")).toBe("~home");
    expect(extractSafeRepoName("file://wsl.localhost/Ubuntu/home/alice/headrace")).toBe("headrace");
    expect(extractSafeRepoName("/mnt/c/Users/alice")).toBe("~home");
    expect(extractSafeRepoName("/mnt/c/Users/alice/headrace")).toBe("headrace");
    expect(extractSafeRepoNameFromClaudeProjectDir("-System-Volumes-Data-Users-danielkim")).toBe(
      "~home",
    );
    expect(
      extractSafeRepoNameFromClaudeProjectDir("-System-Volumes-Data-Users-danielkim-headrace"),
    ).toBe("headrace");
    expect(extractSafeRepoNameFromClaudeProjectDir("-mnt-c-Users-alice")).toBe("~home");
    expect(extractSafeRepoNameFromClaudeProjectDir("-mnt-c-Users-alice-headrace")).toBe("headrace");

    // In-home symlink for Antigravity metadata.json MUST be rejected by O_NOFOLLOW even when target is inside homeDir
    const inHomeTarget = path.join(fakeHome, "safe-in-home-meta.json");
    fs.writeFileSync(
      inHomeTarget,
      JSON.stringify({ cwd: `/Users/${secretUser}/in-home-symlink-repo` }),
      "utf8",
    );
    const symBrainDir = path.join(
      fakeHome,
      ".gemini",
      "antigravity",
      "brain",
      "88888888-aaaa-4bbb-8ccc-dddddddddddd",
    );
    fs.mkdirSync(path.join(symBrainDir, ".system_generated", "logs"), { recursive: true });
    fs.symlinkSync(inHomeTarget, path.join(symBrainDir, "metadata.json"));
    fs.writeFileSync(
      path.join(symBrainDir, ".system_generated", "logs", "transcript.jsonl"),
      `${JSON.stringify({
        type: "PLANNER_RESPONSE",
        timestamp: new Date(NOW - 10_000).toISOString(),
        model: "gemini-4-neon-xhigh",
        input_tokens: 300,
        output_tokens: 100,
      })}\n`,
      "utf8",
    );

    const snap2 = await collectLocalTelemetry({
      homeDir: fakeHome,
      nowMs: NOW,
      windowHours: 24,
      execFile: mockExecFileEdge,
      fetch: mockFetchEdge,
    });
    const agyProvider2 = snap2.providers.find((p) => p.provider === "antigravity");
    const agyUnknown2 = agyProvider2?.usageByRepo?.find((r) => r.repo === "unknown");
    expect(agyUnknown2).toBeDefined();
    expect(agyUnknown2?.totalTokens).toBe(900); // 500 + 400 parsed cleanly as unknown
    expect(agyUnknown2?.turns).toBe(2);
    expect(JSON.stringify(snap2.usageByRepo)).not.toContain("in-home-symlink-repo");
  });
});
