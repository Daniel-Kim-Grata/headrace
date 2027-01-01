import { describe, expect, it } from "vitest";
import {
  type ArenaRunRecord,
  type SwarmRunRecord,
  assertSafeReplayId,
  buildArenaReplay,
  buildSwarmReplay,
  formatReplayMarkdown,
  formatReplayText,
  scrubReplayText,
  stripAnsiAndControlChars,
} from "../src/index.js";

const BASE_MS = Date.parse("2026-12-29T18:00:00.000Z");
const iso = (offsetMs: number) => new Date(BASE_MS + offsetMs).toISOString();

function makeFanoutSwarmRecord(): SwarmRunRecord {
  return {
    schemaVersion: 1,
    swarmId: "swarm-fanout-01",
    goal: "Review auth middleware | tighten CSP\nfor /Users/alice/secret/repo owned by alice@corp.com",
    topology: "fanout",
    status: "completed",
    workspacePath: "/Users/alice/secret/repo",
    workspaceId: "ws-auth",
    preset: "quality_first",
    createdAt: iso(0),
    updatedAt: iso(6_500),
    completedAt: iso(6_500),
    spec: {
      swarmId: "swarm-fanout-01",
      goal: "Review auth middleware",
      topology: "fanout",
      workspacePath: "/Users/alice/secret/repo",
      workers: [],
    },
    results: [
      {
        workerId: "reviewer-b",
        role: "reviewer",
        title: "Security | Audit\nPass",
        status: "completed",
        accountId: "claude-max-1",
        accountLabel: "Claude Max (alice@corp.com acct_99999999)",
        provider: "anthropic",
        modelId: "claude-opus-4-6",
        family: "anthropic",
        worktreePath: "/Users/alice/secret/repo/.worktrees/wt-sec",
        branchName: "agent/sec-audit-secret-branch",
        startedAt: iso(1_200),
        completedAt: iso(5_700),
        durationMs: 4_500,
        attempts: 2,
        output: "Found CSP gap. Token sk-proj-1234567890abcdef should never be logged.",
        usage: {
          inputTokens: 1_200,
          outputTokens: 800,
          totalTokens: 2_000,
          estimatedCostUsd: 0,
        },
        modifiedFiles: ["/Users/alice/secret/repo/src/auth.ts"],
      },
      {
        workerId: "reviewer-a",
        role: "reviewer",
        title: "Behavior Check",
        status: "failed",
        accountId: "openai-payg",
        accountLabel: "OpenAI PAYG org_secret12",
        provider: "openai",
        modelId: "gpt-5.3-codex",
        family: "openai",
        worktreePath: "/home/bob/work/private-wt",
        branchName: "agent/private-branch-2",
        startedAt: iso(200),
        completedAt: iso(1_800),
        durationMs: 1_600,
        attempts: 3,
        error:
          "\u001b[31mError\u001b[0m in C:\\Users\\carol\\app\\auth.ts for user_987654 sub_123456 cus_998877 uuid 550e8400-e29b-41d4-a716-446655440000 | rate limit",
        usage: {
          inputTokens: 600,
          outputTokens: 200,
          totalTokens: 800,
          estimatedCostUsd: 0.006,
        },
      },
    ],
    synthesis: {
      workerId: "synthesizer",
      role: "synthesizer",
      title: "Final Synthesis",
      status: "completed",
      accountId: "gemini-pro-1",
      accountLabel: "Gemini Pro",
      provider: "google",
      modelId: "gemini-2.5-pro",
      family: "google",
      startedAt: iso(5_700),
      completedAt: iso(6_500),
      durationMs: 800,
      attempts: 1,
      output:
        "Enforce strict CSP nonce and rotate key sk-proj-1234567890abcdef in /Users/alice/secret/repo.",
      usage: {
        inputTokens: 1_000,
        outputTokens: 500,
        totalTokens: 1_500,
        estimatedCostUsd: 0,
      },
    },
    events: [],
    summary: "Completed with 1 failed worker.",
  };
}

function makeDebateSwarmRecord(): SwarmRunRecord {
  return {
    schemaVersion: 1,
    swarmId: "swarm-debate-02",
    goal: "Design zero-downtime ledger migration",
    topology: "debate",
    status: "completed",
    preset: "balanced",
    createdAt: iso(0),
    updatedAt: iso(10_000),
    completedAt: iso(10_000),
    spec: {
      swarmId: "swarm-debate-02",
      goal: "Design zero-downtime ledger migration",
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
        provider: "anthropic",
        modelId: "claude-opus-4-6",
        family: "anthropic",
        startedAt: iso(0),
        completedAt: iso(2_000),
        durationMs: 2_000,
        attempts: 1,
        output: "1. **Proposal** — Dual-write shadow ledger with backfill.",
        usage: { inputTokens: 800, outputTokens: 400, totalTokens: 1_200, estimatedCostUsd: 0 },
      },
      {
        workerId: "debate-r1-d2",
        role: "researcher",
        title: "Round 1 Draft — Debater B",
        round: 1,
        debaterSlot: 2,
        status: "completed",
        provider: "openai",
        modelId: "gpt-5.4",
        family: "openai",
        startedAt: iso(100),
        completedAt: iso(2_500),
        durationMs: 2_400,
        attempts: 1,
        output: "1. **Proposal** — Expand-contract migration with triggers.",
        usage: { inputTokens: 900, outputTokens: 500, totalTokens: 1_400, estimatedCostUsd: 0 },
      },
      {
        workerId: "debate-r2-d1",
        role: "reviewer",
        title: "Round 2 Critique — Debater A",
        round: 2,
        debaterSlot: 1,
        status: "completed",
        provider: "anthropic",
        modelId: "claude-opus-4-6",
        family: "anthropic",
        startedAt: iso(3_000),
        completedAt: iso(6_000),
        durationMs: 3_000,
        attempts: 1,
        output: "1. **Blind Spots** — Trigger locks hot rows under peak write traffic.",
        usage: { inputTokens: 1_400, outputTokens: 600, totalTokens: 2_000, estimatedCostUsd: 0 },
      },
      {
        workerId: "debate-r2-d2",
        role: "reviewer",
        title: "Round 2 Critique — Debater B",
        round: 2,
        debaterSlot: 2,
        status: "completed",
        provider: "openai",
        modelId: "gpt-5.4",
        family: "openai",
        startedAt: iso(3_100),
        completedAt: iso(6_500),
        durationMs: 3_400,
        attempts: 1,
        output: "1. **Blind Spots** — Async dual-write drifts without idempotency keys.",
        usage: { inputTokens: 1_500, outputTokens: 700, totalTokens: 2_200, estimatedCostUsd: 0 },
      },
    ],
    synthesis: {
      workerId: "synthesizer",
      role: "synthesizer",
      title: "Adversarial Debate Judge",
      status: "completed",
      provider: "google",
      modelId: "gemini-2.5-pro",
      family: "google",
      startedAt: iso(7_000),
      completedAt: iso(10_000),
      durationMs: 3_000,
      attempts: 1,
      output: [
        "## 1. Battle-Tested Consensus Answer",
        "- Use expand-contract schema with idempotent outbox CDC backfill rather than synchronous DB triggers.",
        "- Gate cutover behind dual-read parity verification for 24h (contact alice@corp.com at /Users/alice/secret/repo).",
        "",
        "## 2. Blind Spots & Edge Cases Caught in Debate",
        "- Synchronous triggers cause write amplification and deadlocks on hot ledger accounts.",
        "- Missing monotonic idempotency keys silently duplicate retried settlement events.",
        "",
        "## 3. Dissent Log",
        "- Debater B preferred SQL triggers for simplicity; rejected due to lock contention under burst load.",
        "",
        "## 4. Provenance & Round Matrix",
        "| Debater | Round | Model | Contribution |",
        "| --- | --- | --- | --- |",
        "| Debater A | R1-R2 | claude-opus-4-6 | Identified trigger lock contention |",
        "| Debater B | R1-R2 | gpt-5.4 | Caught dual-write idempotency drift |",
      ].join("\n"),
      usage: { inputTokens: 2_000, outputTokens: 900, totalTokens: 2_900, estimatedCostUsd: 0 },
    },
    events: [],
  };
}

function makeArenaRecord(): ArenaRunRecord {
  return {
    schemaVersion: 1,
    arenaId: "arena-cmp-01",
    createdAt: iso(0),
    completedAt: iso(5_500),
    status: "completed",
    dryRun: false,
    prompt:
      "Compare lock-free ring buffers vs channels for /Users/alice/secret/repo (alice@corp.com)",
    promptHash: "abc123",
    taskClass: "backend_implementation",
    preset: "balanced",
    weight: "medium",
    trustTier: "private",
    requireZeroDataRetention: false,
    plan: [],
    contestants: [
      {
        slotIndex: 0,
        accountId: "claude-max-1",
        accountLabel: "Claude Max acct_99999999",
        provider: "anthropic",
        family: "anthropic",
        modelId: "claude-sonnet-4-6",
        billingKind: "subscription",
        status: "completed",
        output: "Ring buffers give bounded latency.",
        startedAt: iso(100),
        completedAt: iso(2_100),
        durationMs: 2_000,
        ttftMs: 320,
        queueWaitMs: 10,
        streamingNative: true,
        tokensPerSec: 65,
        usage: { promptTokens: 400, completionTokens: 600, totalTokens: 1_000 },
        estimatedApiEquivalentUsd: 0.006,
        estimatedAvoidedPaygUsd: 0.006,
        quotaImpact: {
          beforeRemainingPercent: 80,
          afterRemainingPercent: 79.5,
          deltaPercent: -0.5,
          spilloverUrgency: 0.4,
          paceRatio: 1.0,
          rescuedSpillover: false,
          billingKind: "subscription",
        },
      },
      {
        slotIndex: 1,
        accountId: "openai-payg",
        accountLabel: "OpenAI PAYG",
        provider: "openai",
        family: "openai",
        modelId: "gpt-5.3-codex",
        billingKind: "api_payg",
        status: "completed",
        output: "Bounded channels simplify MPMC backpressure.",
        startedAt: iso(0),
        completedAt: iso(3_400),
        durationMs: 3_400,
        ttftMs: 480,
        queueWaitMs: 5,
        streamingNative: true,
        tokensPerSec: 52,
        usage: { promptTokens: 400, completionTokens: 800, totalTokens: 1_200 },
        estimatedApiEquivalentUsd: 0.009,
        estimatedAvoidedPaygUsd: 0,
        quotaImpact: {
          beforeRemainingPercent: null,
          afterRemainingPercent: null,
          deltaPercent: null,
          spilloverUrgency: 0,
          paceRatio: 0,
          rescuedSpillover: false,
          billingKind: "api_payg",
        },
      },
    ],
    judge: {
      status: "completed",
      judgeAccountId: "gemini-pro-1",
      judgeAccountLabel: "Gemini Pro (alice@corp.com)",
      judgeProvider: "google",
      judgeFamily: "google",
      judgeModelId: "gemini-2.5-pro",
      judgeCrossFamily: true,
      blindOrder: [
        { label: "A", contestantIndex: 0, accountId: "claude-max-1", modelId: "claude-sonnet-4-6" },
        { label: "B", contestantIndex: 1, accountId: "openai-payg", modelId: "gpt-5.3-codex" },
      ],
      scores: [
        {
          label: "A",
          contestantIndex: 0,
          accountId: "claude-max-1",
          modelId: "claude-sonnet-4-6",
          accuracy: 9.2,
          completeness: 9.0,
          clarity: 9.4,
          conciseness: 9.1,
          overallScore: 9.2,
          rationale:
            "Crisp memory-ordering | cache-line\nanalysis with sk-proj-1234567890abcdef redacted.",
        },
        {
          label: "B",
          contestantIndex: 1,
          accountId: "openai-payg",
          modelId: "gpt-5.3-codex",
          accuracy: 8.6,
          completeness: 8.8,
          clarity: 8.5,
          conciseness: 8.4,
          overallScore: 8.6,
          rationale: "Strong MPMC trade-offs in /Users/alice/secret/repo.",
        },
      ],
      winnerLabel: "A",
      winnerContestantIndex: 0,
      winnerAccountId: "claude-max-1",
      winnerModelId: "claude-sonnet-4-6",
      verdictSummary:
        "Candidate A wins for memory-ordering precision (ref 550e8400-e29b-41d4-a716-446655440000).",
      durationMs: 1_500,
    },
    winners: {},
    advisories: [],
    totalDurationMs: 5_500,
    totalEstimatedApiEquivalentUsd: 0.015,
    totalEstimatedAvoidedPaygUsd: 0.006,
  };
}

describe("Headrace v1.5.0 Core Replay, Waterfall & Markdown Export", () => {
  it("builds fanout swarm replay with waterfall, failover counts, model efficiency, and zero PII/paths/secrets", () => {
    const record = makeFanoutSwarmRecord();
    const doc = buildSwarmReplay(record, { homeDir: "/Users/alice" });
    const md = formatReplayMarkdown(doc);
    const txt = formatReplayText(doc);

    expect(doc.schemaVersion).toBe(1);
    expect(doc.kind).toBe("swarm");
    expect(doc.id).toBe("swarm-fanout-01");
    expect(doc.topology).toBe("fanout");
    expect(doc.totalDurationMs).toBe(6_500);
    expect(doc.totals.spanCount).toBe(3);
    expect(doc.totals.completedCount).toBe(2);
    expect(doc.totals.failedCount).toBe(1);
    expect(doc.totals.failoverCount).toBe(3); // (2-1) + (3-1) + (1-1)
    expect(doc.totals.totalTokens).toBe(4_300);
    expect(doc.totals.estimatedCostUsd).toBe(0.006);
    expect(doc.totals.estimatedAvoidedPaygUsd).toBeGreaterThan(0);
    expect(doc.waterfall.map((s) => s.id)).toEqual(["reviewer-a", "reviewer-b", "synthesizer"]);
    expect(doc.modelSummary).toHaveLength(3);

    // Zero PII, zero host paths, zero secrets, zero worktree/branch/ANSI leaks across JSON, MD, and Text
    const forbiddenTokens = [
      "/Users/alice/secret/repo",
      "/Users/alice",
      "/home/bob/work/private-wt",
      "C:\\Users\\carol\\app",
      "alice@corp.com",
      "sk-proj-1234567890abcdef",
      "acct_99999999",
      "org_secret12",
      "user_987654",
      "sub_123456",
      "cus_998877",
      "550e8400-e29b-41d4-a716-446655440000",
      "wt-sec",
      "agent/sec-audit-secret-branch",
      "agent/private-branch-2",
      "worktreePath",
      "workspacePath",
      "branchName",
      "modifiedFiles",
      "\u001b",
    ];
    for (const payload of [JSON.stringify(doc), md, txt]) {
      for (const secret of forbiddenTokens) {
        expect(payload).not.toContain(secret);
      }
    }

    // Markdown GFM table escaping & 30-char ASCII waterfall bar inside fenced ```text block
    expect(md).toContain("```text");
    expect(md).toContain("\\|");
    const wfBlock = md.match(/```text\n([\s\S]*?)\n```/)?.[1] ?? "";
    const barMatches = [...wfBlock.matchAll(/\[([ =>#x]{30})\]/g)];
    expect(barMatches).toHaveLength(3);
  });

  it("builds multi-round Debate swarm replay with per-round stats and scrubbed highlights", () => {
    const doc = buildSwarmReplay(makeDebateSwarmRecord(), { homeDir: "/Users/alice" });
    const md = formatReplayMarkdown(doc);
    const txt = formatReplayText(doc);

    expect(doc.topology).toBe("debate");
    expect(doc.debate).toBeDefined();
    expect(doc.debate?.rounds).toEqual([
      { round: 1, participants: 2, completed: 2, avgDurationMs: 2_200 },
      { round: 2, participants: 2, completed: 2, avgDurationMs: 3_200 },
    ]);
    expect(doc.debate?.highlights.consensus.length).toBeGreaterThanOrEqual(2);
    expect(doc.debate?.highlights.blindSpots.length).toBeGreaterThanOrEqual(2);
    expect(doc.debate?.highlights.dissent.length).toBeGreaterThanOrEqual(1);
    expect(doc.debate?.highlights.provenance.length).toBeGreaterThanOrEqual(2);

    // Zero PII in debate highlights & exports
    for (const payload of [JSON.stringify(doc), md, txt]) {
      expect(payload).not.toContain("alice@corp.com");
      expect(payload).not.toContain("/Users/alice/secret/repo");
    }
    expect(md).toContain("## Debate Rounds & Highlights");
    expect(md).toContain("### Blind Spots & Edge Cases");
    expect(md).toContain("### Dissent Log");
    expect(txt).toContain("Debate Rounds:");
  });

  it("builds Arena replay with TTFT waterfall, blind judge rubric, winner, and zero PII", () => {
    const doc = buildArenaReplay(makeArenaRecord(), { homeDir: "/Users/alice" });
    const md = formatReplayMarkdown(doc);
    const txt = formatReplayText(doc);

    expect(doc.kind).toBe("arena");
    expect(doc.taskClass).toBe("backend_implementation");
    expect(doc.waterfall).toHaveLength(3); // 2 contestants + judge
    expect(doc.waterfall[0]?.kind).toBe("contestant");
    expect(doc.waterfall[0]?.ttftMs).toBe(480);
    expect(doc.waterfall[1]?.ttftMs).toBe(320);
    expect(doc.waterfall[2]?.kind).toBe("judge");
    expect(doc.waterfall[2]?.startOffsetMs).toBe(3_400);
    expect(doc.totals.estimatedCostUsd).toBe(0.009);
    expect(doc.totals.estimatedAvoidedPaygUsd).toBe(0.006);

    expect(doc.judge?.winnerModelId).toBe("claude-sonnet-4-6");
    expect(doc.judge?.crossFamily).toBe(true);
    expect(doc.judge?.scores).toHaveLength(2);
    expect(doc.judge?.scores[0]?.overallScore).toBe(9.2);

    for (const payload of [JSON.stringify(doc), md, txt]) {
      expect(payload).not.toContain("/Users/alice/secret/repo");
      expect(payload).not.toContain("alice@corp.com");
      expect(payload).not.toContain("sk-proj-1234567890abcdef");
      expect(payload).not.toContain("acct_99999999");
      expect(payload).not.toContain("550e8400-e29b-41d4-a716-446655440000");
      expect(payload).not.toContain("\u001b");
    }

    expect(md).toContain("## Blind Judge Rubric");
    expect(md).toContain("ttft=320ms");
    expect(md).toContain("\\| cache-line");
    expect(txt).toContain("Blind Judge [completed]");
  });

  it("handles missing and out-of-order timestamps deterministically with non-negative offsets", () => {
    const skewed: SwarmRunRecord = {
      schemaVersion: 1,
      swarmId: "swarm-skew-01",
      goal: "Clock skew handling",
      topology: "fanout",
      status: "completed",
      preset: "balanced",
      createdAt: iso(5_000), // later than worker startedAt!
      updatedAt: iso(6_000),
      spec: {
        swarmId: "swarm-skew-01",
        goal: "Clock skew handling",
        topology: "fanout",
        workers: [],
      },
      results: [
        {
          workerId: "w-early",
          role: "implementer",
          title: "Early Worker",
          status: "completed",
          startedAt: iso(2_000), // 3s BEFORE record.createdAt
          durationMs: 1_500,
          attempts: 1,
        },
        {
          workerId: "w-missing-ts",
          role: "reviewer",
          title: "Missing Timestamps",
          status: "completed",
          durationMs: 900,
          attempts: 1,
        },
      ],
      events: [],
    };

    const doc = buildSwarmReplay(skewed);
    expect(doc.waterfall.every((s) => s.startOffsetMs >= 0)).toBe(true);
    expect(doc.waterfall.map((s) => s.id)).toEqual(["w-early", "w-missing-ts"]);
    expect(doc.waterfall[0]?.startOffsetMs).toBe(0);
    expect(doc.waterfall[1]?.startOffsetMs).toBe(0);
    expect(doc.totalDurationMs).toBeGreaterThanOrEqual(1_500);
  });

  it("falls back to worker outputs and deterministic provenance when debate synthesis omits structured headings", () => {
    const rec = makeDebateSwarmRecord();
    if (rec.synthesis) {
      rec.synthesis = {
        ...rec.synthesis,
        output: "Unified answer: use outbox CDC backfill for safe zero-downtime cutover.",
      };
    }
    const doc = buildSwarmReplay(rec, { homeDir: "/Users/alice" });
    expect(doc.debate?.highlights.consensus.length).toBeGreaterThanOrEqual(1);
    expect(doc.debate?.highlights.blindSpots.length).toBeGreaterThanOrEqual(2);
    expect(doc.debate?.highlights.provenance.length).toBeGreaterThanOrEqual(2);
    expect(doc.debate?.highlights.provenance.some((p) => p.includes("Debater A"))).toBe(true);
  });

  it("validates replay IDs strictly and rejects traversal, prototype keys, and CRLF", () => {
    expect(assertSafeReplayId("swarm-abc_1.2")).toBe("swarm-abc_1.2");
    for (const bad of [
      "",
      ".",
      "..",
      "__proto__",
      "constructor",
      "prototype",
      "../secret",
      "swarm\r\nX-Inject: 1",
      "bad id with spaces",
      "a".repeat(97),
    ]) {
      expect(() => assertSafeReplayId(bad)).toThrow();
    }
  });

  it("scrubs hostile judgeModelId before building judge span, modelSummary, and all exports", () => {
    const rec = makeArenaRecord();
    const hostilePathJudgeModelId =
      "/Users/alice/models/alice@corp.com-sk-proj-1234567890abcdef1234\u001b[31m";
    if (rec.judge) {
      rec.judge = { ...rec.judge, judgeModelId: hostilePathJudgeModelId };
    }

    const doc = buildArenaReplay(rec, { homeDir: "/Users/alice" });
    const md = formatReplayMarkdown(doc);
    const txt = formatReplayText(doc);
    const judgeSpan = doc.waterfall.find((s) => s.kind === "judge");
    expect(judgeSpan).toBeDefined();
    expect(judgeSpan?.modelId).toBe(doc.judge?.judgeModelId);
    expect(judgeSpan?.modelId).toBe("[redacted-path]");

    const forbidden = [
      "/Users/alice",
      "alice@corp.com",
      "sk-proj-1234567890abcdef1234",
      "\u001b",
      "\u009b",
    ];
    for (const payload of [
      judgeSpan?.modelId ?? "",
      judgeSpan?.label ?? "",
      JSON.stringify(doc.modelSummary),
      JSON.stringify(doc),
      md,
      txt,
    ]) {
      for (const secret of forbidden) {
        expect(payload).not.toContain(secret);
      }
    }

    // Also verify space-separated hostile tokens + 8-bit C1 ANSI inside judgeModelId
    const rec2 = makeArenaRecord();
    if (rec2.judge) {
      rec2.judge = {
        ...rec2.judge,
        judgeModelId:
          "local-gguf /Users/alice/weights.gguf alice@corp.com sk-proj-1234567890abcdef1234 \u009b31mRED\u009b0m",
      };
    }
    const doc2 = buildArenaReplay(rec2, { homeDir: "/Users/alice" });
    const judgeSpan2 = doc2.waterfall.find((s) => s.kind === "judge");
    expect(judgeSpan2?.modelId).toBe(doc2.judge?.judgeModelId);
    expect(judgeSpan2?.modelId).toContain("RED");
    for (const payload of [
      JSON.stringify(doc2),
      formatReplayMarkdown(doc2),
      formatReplayText(doc2),
    ]) {
      for (const secret of [...forbidden, "weights.gguf"]) {
        expect(payload).not.toContain(secret);
      }
    }
  });

  it("redacts file:// host URIs and Windows drive-letter user paths in single-line and multiline scrubbing", () => {
    const samples = [
      "Read file:///etc/passwd for details",
      "Leak file:///private/var/folders/ab/1234/secret.ts here",
      "Local file:///Users/alice/app.ts opened",
      "Win URI file:///C:/Users/bob/Desktop/key.txt found",
      "Win sys file:///C:/Windows/System32/config found",
      "Win slash C:/Users/alice/app.ts opened",
      "Win backslash C:\\Users\\carol\\repo\\secret.env opened",
    ];
    for (const sample of samples) {
      const cleaned = scrubReplayText(sample, { homeDir: "/Users/alice" });
      expect(cleaned).toContain("[redacted-path]");
      for (const leaked of [
        "file://",
        "/etc/passwd",
        "/private/var",
        "secret.ts",
        "/Users/alice",
        "app.ts",
        "C:",
        "bob",
        "key.txt",
        "System32",
        "carol",
        "secret.env",
      ]) {
        expect(cleaned, `sample "${sample}" leaked "${leaked}" -> "${cleaned}"`).not.toContain(
          leaked,
        );
      }
    }

    // Verify multiline debate synthesis parsing (`scrubMultilineRawForParsing`) redacts all of them too
    const debateRec = makeDebateSwarmRecord();
    if (debateRec.synthesis) {
      debateRec.synthesis = {
        ...debateRec.synthesis,
        output: [
          "## 1. Consensus",
          "- Checked file:///etc/passwd and file:///Users/alice/app.ts cleanly.",
          "## 2. Blind Spots",
          "- Avoid reading file:///C:/Users/bob/Desktop/key.txt or C:/Users/alice/app.ts directly.",
        ].join("\n"),
      };
    }
    const doc = buildSwarmReplay(debateRec, { homeDir: "/Users/alice" });
    const payloads = [JSON.stringify(doc), formatReplayMarkdown(doc), formatReplayText(doc)];
    for (const payload of payloads) {
      for (const leaked of [
        "file://",
        "/etc/passwd",
        "/Users/alice",
        "C:/Users",
        "C:[redacted-path]",
        "key.txt",
        "app.ts",
      ]) {
        expect(payload).not.toContain(leaked);
      }
    }
  });

  it("scrubs hostile swarm workerId/synthesizer.workerId and strips 8-bit C1 ANSI control sequences", () => {
    // Direct 8-bit C1 CSI / OSC / C1 control byte tests
    expect(stripAnsiAndControlChars("\u009b31mRED\u009b0m")).toBe("RED");
    expect(stripAnsiAndControlChars("\u009d0;title\u009cVisible")).toBe("Visible");
    expect(stripAnsiAndControlChars("\u009d0;title\u0007Visible")).toBe("Visible");
    expect(stripAnsiAndControlChars("\u009d0;title\u001b\\Visible")).toBe("Visible");
    expect(stripAnsiAndControlChars("\u0080\u0085\u0090\u009fClean")).toBe("Clean");
    expect(scrubReplayText("\u009b31mRED\u009b0m \u009d0;title\u009cOK")).toBe("RED OK");

    const rec = makeFanoutSwarmRecord();
    const [firstResult, secondResult] = rec.results;
    expect(firstResult).toBeDefined();
    expect(secondResult).toBeDefined();
    if (!firstResult || !secondResult) return;
    rec.results = [
      {
        ...firstResult,
        workerId: "worker-alice@corp.com-acct_123456-550e8400-e29b-41d4-a716-446655440000",
        title: "",
      },
      {
        ...secondResult,
        workerId: "\u009b31m\u009b0m",
        title: "\u009b31mRED\u009b0m \u009d0;evil-title\u009cCheck",
      },
    ];
    if (rec.synthesis) {
      rec.synthesis = {
        ...rec.synthesis,
        workerId: "synth-bob@corp.com-file:///etc/passwd-\u009d0;title\u009c",
      };
    }

    const doc = buildSwarmReplay(rec, { homeDir: "/Users/alice" });
    const md = formatReplayMarkdown(doc);
    const txt = formatReplayText(doc);

    // Worker whose ID consisted purely of C1 ANSI falls back to "worker"
    expect(doc.waterfall.some((s) => s.id === "worker")).toBe(true);
    expect(doc.waterfall.some((s) => s.label === "RED Check")).toBe(true);

    const forbidden = [
      "alice@corp.com",
      "bob@corp.com",
      "acct_123456",
      "550e8400-e29b-41d4-a716-446655440000",
      "file://",
      "/etc/passwd",
      "evil-title",
      "0;title",
      "\u009b",
      "\u009d",
      "\u009c",
      "\u001b",
    ];
    for (const payload of [JSON.stringify(doc), md, txt]) {
      for (const secret of forbidden) {
        expect(payload).not.toContain(secret);
      }
    }
  });

  it("escapes backslashes before pipes in GFM Markdown tables so a\\|b never splits columns", () => {
    const countGfmColumns = (row: string): number => {
      const trimmed = row.trim();
      if (!trimmed.startsWith("|") || !trimmed.endsWith("|")) return 0;
      let cols = 0;
      let backslashes = 0;
      for (let i = 1; i < trimmed.length; i += 1) {
        const ch = trimmed[i];
        if (ch === "\\") {
          backslashes += 1;
          continue;
        }
        if (ch === "|" && backslashes % 2 === 0) {
          cols += 1;
        }
        backslashes = 0;
      }
      return cols;
    };

    const assertEveryTableHasUniformColumns = (md: string): void => {
      const lines = md.split("\n");
      let inFence = false;
      let headerCols: number | null = null;
      let tableCount = 0;
      for (const line of lines) {
        if (line.trim().startsWith("```")) {
          inFence = !inFence;
          headerCols = null;
          continue;
        }
        if (inFence) continue;
        const trimmed = line.trim();
        if (trimmed.startsWith("|") && trimmed.endsWith("|")) {
          const cols = countGfmColumns(trimmed);
          if (headerCols === null) {
            headerCols = cols;
            tableCount += 1;
          } else {
            expect(cols, `GFM column split in row: ${trimmed}`).toBe(headerCols);
          }
        } else {
          headerCols = null;
        }
      }
      expect(tableCount).toBeGreaterThanOrEqual(3);
    };

    const swarmRec = makeFanoutSwarmRecord();
    swarmRec.goal = "Audit regex a\\|b and pipe x|y";
    const [swFirst, swSecond] = swarmRec.results;
    expect(swFirst).toBeDefined();
    expect(swSecond).toBeDefined();
    if (!swFirst || !swSecond) return;
    swarmRec.results = [
      {
        ...swFirst,
        title: "Check a\\|b and c|d and trail\\",
      },
      {
        ...swSecond,
        error: "Parser failed on a\\|b and e\\\\|f",
      },
    ];
    const swarmMd = formatReplayMarkdown(buildSwarmReplay(swarmRec, { homeDir: "/Users/alice" }));
    expect(swarmMd).toContain("a\\\\\\|b");
    expect(swarmMd).toContain("c\\|d");
    assertEveryTableHasUniformColumns(swarmMd);

    const arenaRec = makeArenaRecord();
    if (arenaRec.judge) {
      arenaRec.judge = {
        ...arenaRec.judge,
        verdictSummary: "Handled regex a\\|b cleanly.",
        scores: arenaRec.judge.scores.map((s) => ({
          ...s,
          rationale: "Parsed a\\|b and x|y without breaking table",
        })),
      };
    }
    const arenaMd = formatReplayMarkdown(buildArenaReplay(arenaRec, { homeDir: "/Users/alice" }));
    expect(arenaMd).toContain("a\\\\\\|b");
    expect(arenaMd).toContain("x\\|y");
    assertEveryTableHasUniformColumns(arenaMd);
  });
});
