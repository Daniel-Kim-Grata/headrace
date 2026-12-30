import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  AskValidationError,
  assertSafeAskProfileId,
  buildAskGatewayRequest,
  buildAskMessages,
  buildConsensusSwarmRequest,
  extractAskUsageFromEnvelope,
  extractConsensusSummary,
  formatAskProvenanceFooter,
  formatConsensusOutput,
  scrubAskText,
} from "../src/ask.js";
import type { RoutingProfile, SwarmRunRecord, TaskClass } from "../src/types.js";

const ALL_CANONICAL_TASK_CLASSES: TaskClass[] = [
  "architecture_planning",
  "backend_implementation",
  "frontend_ui_design",
  "bug_triage_debugging",
  "adversarial_code_review",
  "browser_e2e_qa",
  "mobile_qa",
  "multimodal_creative_review",
  "copy_and_scriptwriting",
  "quant_math_modeling",
  "fast_indexing_grep",
];

describe("v1.8.0 Pillar 3 Core: ask.ts", () => {
  it("builds trimmed ask messages with optional system prompt and rejects empty prompts", () => {
    expect(buildAskMessages("  Hello world  ")).toEqual([{ role: "user", content: "Hello world" }]);
    expect(buildAskMessages("  Solve X ", "  Be concise  ")).toEqual([
      { role: "system", content: "Be concise" },
      { role: "user", content: "Solve X" },
    ]);
    expect(buildAskMessages("Solve X", "   ")).toEqual([{ role: "user", content: "Solve X" }]);

    expect(() => buildAskMessages("   ")).toThrow(AskValidationError);
    expect(() => buildAskMessages("")).toThrow(AskValidationError);
  });

  it("builds gateway /v1/chat/completions and /api/route/explain requests with headers, max_tokens, and profile support", () => {
    const syntheticBearer = ["hr", "SyntheticBearer99887766"].join("_");
    const liveReq = buildAskGatewayRequest({
      prompt: "Explain spillover routing",
      systemPrompt: "Respond in 2 bullets",
      profile: "regulated-zdr",
      preset: "quality_first",
      taskClass: "adversarial_code_review",
      weight: "heavy",
      trustTier: "regulated",
      requireZeroDataRetention: true,
      stream: true,
      maxTokens: 2048,
      bearerToken: syntheticBearer,
    });

    expect(liveReq.path).toBe("/v1/chat/completions");
    expect(liveReq.method).toBe("POST");
    expect(liveReq.headers).toEqual({
      "content-type": "application/json",
      "x-headrace-profile": "regulated-zdr",
      "x-headrace-task-class": "adversarial_code_review",
      "x-headrace-preset": "quality_first",
      "x-headrace-weight": "heavy",
      "x-headrace-trust-tier": "regulated",
      "x-headrace-zero-retention": "true",
      authorization: `Bearer ${syntheticBearer}`,
    });
    expect(liveReq.body).toEqual({
      model: "auto",
      stream: true,
      messages: [
        { role: "system", content: "Respond in 2 bullets" },
        { role: "user", content: "Explain spillover routing" },
      ],
      max_tokens: 2048,
    });

    // When profile is passed without overrides, omits default routing headers so gateway applies profile
    const profileOnlyReq = buildAskGatewayRequest({
      prompt: "Audit config",
      profile: "surplus-drain",
    });
    expect(profileOnlyReq.headers["x-headrace-profile"]).toBe("surplus-drain");
    expect(profileOnlyReq.headers["x-headrace-preset"]).toBeUndefined();
    expect(profileOnlyReq.headers["x-headrace-trust-tier"]).toBeUndefined();
    expect(profileOnlyReq.headers["x-headrace-zero-retention"]).toBeUndefined();
    expect(profileOnlyReq.body.model).toBe("auto");

    // Dry-run targets /api/route/explain with body.profile
    const dryReq = buildAskGatewayRequest({
      prompt: "Check route",
      profile: "local-conserve",
      taskClass: "fast_indexing_grep",
      dryRun: true,
      bearerToken: syntheticBearer,
    });
    expect(dryReq.path).toBe("/api/route/explain");
    expect(dryReq.headers.authorization).toBe(`Bearer ${syntheticBearer}`);
    expect(dryReq.body).toEqual({
      promptSummary: "Check route",
      profile: "local-conserve",
      taskClass: "fast_indexing_grep",
    });

    // Accepts all 11 canonical TaskClass values
    for (const tc of ALL_CANONICAL_TASK_CLASSES) {
      const req = buildAskGatewayRequest({ prompt: "test", taskClass: tc });
      expect(req.headers["x-headrace-task-class"]).toBe(tc);
    }

    // Rejects invalid maxTokens, profile IDs, taskClass, and CRLF header injections
    expect(() => buildAskGatewayRequest({ prompt: "x", maxTokens: 0 })).toThrow(AskValidationError);
    expect(() => buildAskGatewayRequest({ prompt: "x", maxTokens: 128_001 })).toThrow(
      AskValidationError,
    );
    expect(() => buildAskGatewayRequest({ prompt: "x", maxTokens: 12.5 })).toThrow(
      AskValidationError,
    );
    expect(() => buildAskGatewayRequest({ prompt: "x", profile: "__proto__" })).toThrow(
      AskValidationError,
    );
    expect(() => buildAskGatewayRequest({ prompt: "x", profile: "bad\r\nheader" })).toThrow(
      AskValidationError,
    );
    expect(() =>
      buildAskGatewayRequest({ prompt: "x", bearerToken: "bad\r\nInjected: 1" }),
    ).toThrow(AskValidationError);
    expect(() =>
      buildAskGatewayRequest({ prompt: "x", taskClass: "not_a_real_class" as TaskClass }),
    ).toThrow(AskValidationError);
  });

  it("builds consensus swarm payloads with parallel 2..4 validation and monotonic profile security", () => {
    const regulatedProfile: RoutingProfile = {
      schemaVersion: 1,
      id: "regulated-zdr",
      source: "builtin",
      preset: "quality_first",
      trustTier: "regulated",
      requireZeroDataRetention: true,
    };

    const payload = buildConsensusSwarmRequest({
      prompt: "Compare distributed locking strategies",
      systemPrompt: "Focus on linearizability",
      profile: regulatedProfile,
      trustTier: "public", // attempt downgrade -> must stay regulated!
      requireZeroDataRetention: false, // attempt disable -> must stay true!
      workspaceId: "ws-lock",
    });

    expect(payload).toEqual({
      topology: "fanout",
      goal: "System instruction:\nFocus on linearizability\n\nRequest:\nCompare distributed locking strategies",
      fanoutCount: 3,
      maxParallel: 3,
      crossFamily: true,
      runSynthesizer: true,
      dryRun: false,
      preset: "quality_first",
      trustTier: "regulated",
      requireZeroDataRetention: true,
      workspaceId: "ws-lock",
    });

    const explicit2 = buildConsensusSwarmRequest({
      prompt: "Quick check",
      parallel: 2,
      crossFamily: false,
      dryRun: true,
    });
    expect(explicit2.fanoutCount).toBe(2);
    expect(explicit2.maxParallel).toBe(2);
    expect(explicit2.crossFamily).toBe(false);
    expect(explicit2.dryRun).toBe(true);

    const explicit4 = buildConsensusSwarmRequest({ prompt: "Deep check", parallel: 4 });
    expect(explicit4.fanoutCount).toBe(4);

    expect(() => buildConsensusSwarmRequest({ prompt: "x", parallel: 1 })).toThrow(
      AskValidationError,
    );
    expect(() => buildConsensusSwarmRequest({ prompt: "x", parallel: 5 })).toThrow(
      AskValidationError,
    );
    expect(() => buildConsensusSwarmRequest({ prompt: "x", parallel: 2.5 })).toThrow(
      AskValidationError,
    );
  });

  it("extracts normalized token usage from OpenAI, Anthropic, and camelCase envelopes", () => {
    expect(
      extractAskUsageFromEnvelope({
        usage: { prompt_tokens: 120, completion_tokens: 45, total_tokens: 165 },
      }),
    ).toEqual({ promptTokens: 120, completionTokens: 45, totalTokens: 165 });

    expect(
      extractAskUsageFromEnvelope({
        usage: { prompt_tokens: 80, completion_tokens: 20 },
      }),
    ).toEqual({ promptTokens: 80, completionTokens: 20, totalTokens: 100 });

    expect(
      extractAskUsageFromEnvelope({
        usage: { input_tokens: 200, output_tokens: 50 },
      }),
    ).toEqual({ promptTokens: 200, completionTokens: 50, totalTokens: 250 });

    expect(
      extractAskUsageFromEnvelope({
        message: { usage: { input_tokens: 15, output_tokens: 35 } },
      }),
    ).toEqual({ promptTokens: 15, completionTokens: 35, totalTokens: 50 });

    expect(
      extractAskUsageFromEnvelope({
        promptTokens: 10,
        completionTokens: 25,
        totalTokens: 35,
      }),
    ).toEqual({ promptTokens: 10, completionTokens: 25, totalTokens: 35 });

    expect(extractAskUsageFromEnvelope(null)).toBeUndefined();
    expect(extractAskUsageFromEnvelope("invalid")).toBeUndefined();
    expect(extractAskUsageFromEnvelope([])).toBeUndefined();
    expect(extractAskUsageFromEnvelope({ usage: {} })).toBeUndefined();
  });

  it("extracts consensus summaries (with synthesizer and worker fallback) and formats provenance/consensus outputs cleanly", () => {
    const fakeHome = "/Users/alexdev";
    const syntheticSk = ["sk", "ant", "SyntheticSecretValue998877"].join("-");

    const recordWithSynthesis: SwarmRunRecord = {
      schemaVersion: 1,
      swarmId: "swm-cons-1",
      goal: "Design idempotent queue",
      topology: "fanout",
      status: "completed",
      preset: "balanced",
      createdAt: "2026-12-29T10:00:00.000Z",
      updatedAt: "2026-12-29T10:00:04.250Z",
      completedAt: "2026-12-29T10:00:04.250Z",
      spec: {
        goal: "Design idempotent queue",
        topology: "fanout",
        workers: [],
      },
      results: [
        {
          workerId: "worker-1",
          role: "researcher",
          title: "OpenAI",
          status: "completed",
          provider: "openai",
          modelId: "gpt-5.3-codex",
          accountId: "sub-codex",
          durationMs: 1400,
          attempts: 1,
          output: `Use unique dedup key. Found leak ${syntheticSk} in ${fakeHome}/app/index.ts`,
          usage: { inputTokens: 100, outputTokens: 60, totalTokens: 160 },
        },
        {
          workerId: "worker-2",
          role: "researcher",
          title: "Anthropic",
          status: "completed",
          provider: "anthropic",
          modelId: "claude-opus-4-6",
          accountId: "sub-claude",
          durationMs: 1900,
          attempts: 1,
          output: "Pair idempotency key with transactional outbox.",
          usage: { inputTokens: 110, outputTokens: 90, totalTokens: 200 },
        },
      ],
      synthesis: {
        workerId: "synthesizer",
        role: "synthesizer",
        title: "Judge",
        status: "completed",
        provider: "google",
        modelId: "gemini-3-pro",
        accountId: "sub-gemini",
        durationMs: 900,
        attempts: 1,
        output:
          "\x1b[32mConsensus:\x1b[0m Combine unique idempotency keys with a transactional outbox.",
        usage: { totalTokens: 140 },
      },
      events: [],
    };

    const summary = extractConsensusSummary(recordWithSynthesis, fakeHome);
    expect(summary.swarmId).toBe("swm-cons-1");
    expect(summary.status).toBe("completed");
    expect(summary.consensusText).toBe(
      "Consensus: Combine unique idempotency keys with a transactional outbox.",
    );
    expect(summary.synthesizerModelId).toBe("gemini-3-pro");
    expect(summary.synthesizerAccountId).toBe("sub-gemini");
    expect(summary.totalTokens).toBe(500);
    expect(summary.durationMs).toBe(4250);
    expect(summary.participants).toHaveLength(2);
    expect(summary.participants[0]?.excerpt).not.toContain(syntheticSk);
    expect(summary.participants[0]?.excerpt).not.toContain(fakeHome);

    const formatted = formatConsensusOutput(summary, fakeHome);
    expect(formatted).toContain("Combine unique idempotency keys with a transactional outbox.");
    expect(formatted).toContain("2/2 models");
    expect(formatted).toContain("500 tok");
    expect(formatted).toContain("synthesizer=gemini-3-pro");
    expect(formatted).toContain("openai/gpt-5.3-codex");
    expect(formatted).toContain("anthropic/claude-opus-4-6");
    expect(formatted).not.toContain("\x1b");
    expect(formatted).not.toContain(syntheticSk);

    // Fallback cleanly to worker outputs when synthesis & summary are absent
    const noSynthRecord: SwarmRunRecord = {
      ...recordWithSynthesis,
      synthesis: undefined,
      summary: undefined,
    };
    const fallbackSummary = extractConsensusSummary(noSynthRecord, fakeHome);
    expect(fallbackSummary.consensusText).toContain("[gpt-5.3-codex]");
    expect(fallbackSummary.consensusText).toContain("[claude-opus-4-6]");
    expect(fallbackSummary.consensusText).not.toContain(syntheticSk);

    // Provenance footer strips ANSI/PII and formats cleanly
    const footer = formatAskProvenanceFooter(
      {
        provider: "openai",
        modelId: "\x1b[31mgpt-5.3-codex\x1b[0m",
        accountId: "sub-codex",
        tokens: { promptTokens: 40, completionTokens: 60, totalTokens: 100 },
        profile: "surplus-drain",
        preset: "drain_first",
        taskClass: "backend_implementation",
        score: 0.912,
        spilloverUrgency: 0.85,
        attempts: 1,
      },
      fakeHome,
    );
    expect(footer).toBe(
      "[openai/gpt-5.3-codex · sub-codex · 100 tok · profile=surplus-drain · preset=drain_first · class=backend_implementation · score=0.912 · spillover=0.85 · attempts=1]",
    );
  });

  it("scrubAskText strips 7-bit + 8-bit C1 ANSI sequences and scrubs secrets, paths, emails, UUIDs, and OS username", () => {
    const fakeUser = "zaphodbeeblebrox";
    const fakeHome = `/Users/${fakeUser}`;
    const tmpSample = path.join(os.tmpdir(), "headrace-leak-test", "secret.txt");

    const synHr = ["hr", "SyntheticTok12345678"].join("_");
    const synHrgw = ["hrgw", "SyntheticGwTok876543"].join("_");
    const synSk = ["sk", "ant", "SyntheticApiKey99887766"].join("-");
    const synGlpat = ["glpat", "SyntheticTest12345678"].join("-");
    const synGhp = ["ghp", "SyntheticGitHubToken123456"].join("_");
    const synJwt = [
      "eyJhbGciOiJIUzI1NiJ9",
      "eyJzdWIiOiIxMjM0NTY3OCJ9",
      "SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV",
    ].join(".");
    const synHex = "deadbeef".repeat(5);

    const dirty = [
      "\x1b[31mCSI\x1b[0m",
      "\x1b]0;OSC-title\x07",
      "\x1bP1$rDCS\x1b\\",
      "\x1bXSOS\x1b\\",
      "\x1b^PM\x1b\\",
      "\x1b_APC\x1b\\",
      "\u009b32mC1-CSI\u009b0m",
      "\u009d0;C1-OSC\u009c",
      "\u0090C1-DCS\u009c",
      "\u0098C1-SOS\u009c",
      "\u009eC1-PM\u009c",
      "\u009fC1-APC\u009c",
      `tokens: ${synHr} ${synHrgw} ${synSk} ${synGlpat} ${synGhp} ${synJwt} ${synHex}`,
      "pii: alice@example.com 550e8400-e29b-41d4-a716-446655440000 acct_987654321",
      `paths: file://${fakeHome}/repo/a.ts ${fakeHome}/secret/b.ts ${tmpSample} C:\\Users\\bob\\key.txt`,
      `bare user: ${fakeUser} and ${fakeUser.toUpperCase()}`,
      "boundary safe: /tmp2/keep-me",
    ].join("\n");

    const clean = scrubAskText(dirty, fakeHome);
    expect(clean).not.toContain("\x1b");
    expect(clean).not.toMatch(/[\u0080-\u009f]/);
    expect(clean).not.toContain("OSC-title");
    expect(clean).not.toContain("C1-OSC");
    expect(clean).not.toContain("DCS");
    expect(clean).not.toContain("SOS");
    expect(clean).not.toContain("APC");
    expect(clean).not.toContain(synHr);
    expect(clean).not.toContain(synHrgw);
    expect(clean).not.toContain(synSk);
    expect(clean).not.toContain(synGlpat);
    expect(clean).not.toContain(synGhp);
    expect(clean).not.toContain(synJwt);
    expect(clean).not.toContain(synHex);
    expect(clean).not.toContain("alice@example.com");
    expect(clean).not.toContain("550e8400-e29b-41d4-a716-446655440000");
    expect(clean).not.toContain("acct_987654321");
    expect(clean).not.toContain(fakeHome);
    expect(clean).not.toContain("headrace-leak-test");
    expect(clean).not.toContain("C:\\Users\\bob");
    expect(clean.toLowerCase()).not.toContain(fakeUser);
    expect(clean).toContain("[redacted-email]");
    expect(clean).toContain("[redacted-uuid]");
    expect(clean).toContain("[redacted-id]");
    expect(clean).toContain("[redacted-user]");
    expect(clean).toContain("/tmp2/keep-me");
  });

  it("enforces strict profile ID validation (rejecting secret prefixes, dots, uppercase, 1-char, untrimmed, UUID, 32-hex, and OS username)", () => {
    const fakeUser = "zaphodbeeblebrox";
    const fakeHome = `/Users/${fakeUser}`;
    const synHrgw = ["hrgw", "secret123456"].join("_");
    const synHr = ["hr", "token123456"].join("_");
    const synSk = ["sk", "ant", "synthetic9988"].join("-");
    const synGlpat = ["glpat", "synthetic9988"].join("-");
    const synGhp = ["ghp", "synthetic9988"].join("_");
    const synAcct = ["acct", "987654321"].join("_");
    const synOrg = ["org", "987654321"].join("_");
    const synHex = "deadbeef".repeat(4);

    // Valid slugs pass cleanly
    for (const okId of ["ab", "surplus-drain", "regulated-zdr", "my_profile-01"]) {
      expect(assertSafeAskProfileId(okId, fakeHome)).toBe(okId);
    }

    const rejected = [
      synHrgw,
      `prefix-${synHrgw}`,
      synHr,
      `my_${synSk}`,
      synGlpat,
      synGhp,
      synAcct,
      `team-${synOrg}`,
      "a..b",
      "my.profile",
      "UpperCase",
      "a",
      " surplus-drain",
      "surplus-drain ",
      "__proto__",
      "constructor",
      "prototype",
      "550e8400-e29b-41d4-a716-446655440000",
      "p-550e8400-e29b-41d4-a716-446655440000",
      synHex,
      `p-${synHex}`,
      fakeUser,
      `team-${fakeUser}`,
    ];

    // Also verify real host OS username is rejected when non-reserved and >= 3 chars
    try {
      const hostUser = os.userInfo().username.trim().toLowerCase();
      if (
        hostUser.length >= 3 &&
        /^[a-z0-9][a-z0-9_-]{1,63}$/.test(hostUser) &&
        !["root", "user", "admin", "home"].includes(hostUser)
      ) {
        rejected.push(hostUser, `prof-${hostUser}`);
      }
    } catch {
      // Ignore environments without passwd entries.
    }

    for (const bad of rejected) {
      let caught: unknown;
      try {
        assertSafeAskProfileId(bad, fakeHome);
      } catch (err) {
        caught = err;
      }
      expect(caught, `expected assertSafeAskProfileId to reject '${bad}'`).toBeInstanceOf(
        AskValidationError,
      );
      expect((caught as Error).message).not.toContain(synHrgw);
      expect((caught as Error).message).not.toContain(fakeUser);

      expect(
        () => buildAskGatewayRequest({ prompt: "hello", profile: bad, homeDir: fakeHome }),
        `expected buildAskGatewayRequest to reject profile '${bad}'`,
      ).toThrow(AskValidationError);
    }
  });

  it("scrubAskText scrubs bare homeDir and tmpdir before sentence and bracket punctuation while preserving sibling paths", () => {
    const customHome = "/opt/zaphodhome";
    const bareTmp = os.tmpdir().replace(/[\\/]+$/, "");
    const sample = [
      `See ${customHome}.`,
      `Alert ${customHome}!`,
      `Query ${customHome}?`,
      `Bracket [${customHome}]`,
      `Brace {${customHome}}`,
      `Paren (${customHome}).`,
      `Tmp sentence ${bareTmp}.`,
      `Tmp bracket [${bareTmp}]!`,
      "Literal /tmp. and [/tmp] and {/tmp}?",
      `Siblings: /tmp2/keep-me ${customHome}2/keep-me ${customHome}.bak/keep-me`,
    ].join("\n");

    const clean = scrubAskText(sample, customHome);
    expect(clean).toContain("See <redacted-path>.");
    expect(clean).toContain("Alert <redacted-path>!");
    expect(clean).toContain("Query <redacted-path>?");
    expect(clean).toContain("Bracket [<redacted-path>]");
    expect(clean).toContain("Brace {<redacted-path>}");
    expect(clean).toContain("Paren (<redacted-path>).");
    expect(clean).toContain("Tmp sentence <redacted-path>.");
    expect(clean).toContain("Tmp bracket [<redacted-path>]!");
    expect(clean).toContain(
      "Literal <redacted-path>. and [<redacted-path>] and {<redacted-path>}?",
    );
    const nonSiblingLines = clean.split("\n").slice(0, -1).join("\n");
    expect(nonSiblingLines).not.toContain(customHome);
    expect(nonSiblingLines).not.toContain(bareTmp);
    expect(clean).toContain("/tmp2/keep-me");
    expect(clean).toContain(`${customHome}2/keep-me`);
    expect(clean).toContain(`${customHome}.bak/keep-me`);
  });
});
