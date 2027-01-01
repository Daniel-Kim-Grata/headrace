import { describe, expect, it } from "vitest";
import {
  BENCHMARK_ASSERTION_TYPES,
  BENCHMARK_MAX_TOKENS_MAX,
  BENCHMARK_MAX_TOKENS_MIN,
  BENCHMARK_SUITE_IDS,
  BUILTIN_BENCHMARK_SUITES,
  type BenchmarkCaseResult,
  type BenchmarkCaseSpec,
  type BenchmarkPlan,
  type BenchmarkRunReport,
  BenchmarkValidationError,
  DEFAULT_BENCHMARK_TARGETS_LIMIT,
  MAX_BENCHMARK_ASSERTIONS_PER_CASE,
  MAX_BENCHMARK_CASES,
  MAX_BENCHMARK_LATENCY_MS,
  MAX_BENCHMARK_MIN_CHARS,
  MAX_BENCHMARK_PROMPT_CHARS,
  MAX_BENCHMARK_REQUIRED_KEYS,
  MAX_BENCHMARK_SYSTEM_PROMPT_CHARS,
  MAX_BENCHMARK_TARGETS,
  aggregateBenchmarkResults,
  buildCalibrationObservations,
  formatBenchmarkListText,
  formatBenchmarkPlanText,
  formatBenchmarkRunText,
  getBuiltinBenchmarkSuite,
  gradeBenchmarkCaseResponse,
  listBuiltinBenchmarkSuites,
  parseBenchmarkTarget,
  planBenchmarkRun,
  planBenchmarkRunWithBindings,
  projectSafeBenchmarkPlan,
  projectSafeBenchmarkRunReport,
  resolveBenchmarkSuite,
  resolveBenchmarkTargets,
  scrubBenchmarkText,
  summarizeBenchmarkSuite,
  validateBenchmarkAssertion,
  validateBenchmarkCase,
  validateCustomBenchmarkSuite,
} from "../src/benchmarkSuite.js";
import { CANONICAL_TASK_CLASSES } from "../src/profiles.js";
import { QuotaReservationBook } from "../src/quotaReservation.js";
import type {
  AccountRecord,
  AdapterKind,
  GuardrailsConfig,
  ModelSpec,
  TaskClass,
} from "../src/types.js";

const NOW_MS = Date.parse("2026-12-31T12:00:00.000Z");
const FAKE_HOME = "/Users/alexsample";

function joinChunks(chunks: readonly string[], sep = ""): string {
  return chunks.join(sep);
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object") {
    Object.freeze(value);
    for (const key of Object.getOwnPropertyNames(value)) {
      const prop = (value as Record<string, unknown>)[key];
      if (prop && typeof prop === "object" && !Object.isFrozen(prop)) {
        deepFreeze(prop);
      }
    }
  }
  return value;
}

function makeAccount(overrides: Partial<AccountRecord> & { id: string }): AccountRecord {
  const burstResetsAt = new Date(NOW_MS + 4 * 3_600_000).toISOString();
  const weeklyResetsAt = new Date(NOW_MS + 4 * 24 * 3_600_000).toISOString();
  return {
    label: overrides.label ?? overrides.id,
    provider: overrides.provider ?? "anthropic",
    planName: overrides.planName ?? "Claude Max",
    billingKind: overrides.billingKind ?? "subscription",
    models: overrides.models ?? ["claude-sonnet-4-6", "claude-opus-4-6"],
    maxConcurrency: overrides.maxConcurrency ?? 3,
    activeTasks: overrides.activeTasks ?? 0,
    zeroDataRetention: overrides.zeroDataRetention ?? true,
    allowedTrustTiers: overrides.allowedTrustTiers ?? ["public", "private", "regulated"],
    health: overrides.health ?? "healthy",
    reliabilityScore: overrides.reliabilityScore ?? 0.98,
    quota: overrides.quota ?? {
      capturedAt: new Date(NOW_MS).toISOString(),
      source: "mock",
      windows: [
        {
          kind: "burst_5h",
          remainingFraction: 0.85,
          windowDurationMs: 5 * 3_600_000,
          resetsAt: burstResetsAt,
        },
        {
          kind: "weekly",
          remainingFraction: 0.8,
          windowDurationMs: 7 * 24 * 3_600_000,
          resetsAt: weeklyResetsAt,
        },
      ],
    },
    ...overrides,
  };
}

function makeMixedPool(): AccountRecord[] {
  return [
    makeAccount({
      id: "claude-primary",
      label: "Claude Primary",
      provider: "anthropic",
      planGroup: "anthropic:sub-a",
      billingKind: "subscription",
      adapterKind: "claude_cli",
      models: ["claude-opus-4-6", "claude-sonnet-4-6", "claude-haiku-4-5"],
    }),
    makeAccount({
      id: "codex-primary",
      label: "Codex Primary",
      provider: "openai",
      planName: "ChatGPT Pro",
      planGroup: "openai:sub-b",
      billingKind: "subscription",
      adapterKind: "codex_cli",
      models: ["gpt-5.4", "gpt-5.3-codex", "gpt-5-mini"],
    }),
    makeAccount({
      id: "gemini-primary",
      label: "Gemini Primary",
      provider: "google",
      planName: "Gemini Ultra",
      planGroup: "google:sub-c",
      billingKind: "subscription",
      adapterKind: "gemini_cli",
      models: ["gemini-2.5-pro", "gemini-2.5-flash"],
    }),
    makeAccount({
      id: "openrouter-payg",
      label: "OpenRouter PAYG",
      provider: "openrouter",
      planName: "OpenRouter API",
      billingKind: "api_payg",
      adapterKind: "openai_compat",
      models: ["anthropic/claude-3.5-sonnet", "deepseek/deepseek-r1:free"],
      zeroDataRetention: false,
      allowedTrustTiers: ["public", "private"],
      quota: { capturedAt: new Date(NOW_MS).toISOString(), source: "mock", windows: [] },
    }),
    makeAccount({
      id: "ollama-local",
      label: "Local Ollama",
      provider: "local",
      planName: "Local Free",
      billingKind: "local_free",
      adapterKind: "ollama",
      models: ["qwen2.5-coder:32b", "qwen3-coder-local"],
      zeroDataRetention: true,
      allowedTrustTiers: ["public", "private", "regulated"],
      quota: { capturedAt: new Date(NOW_MS).toISOString(), source: "mock", windows: [] },
    }),
  ];
}

function makeValidCustomSuite(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "custom-api-suite",
    name: "Custom API Correctness",
    description: "Verifies deterministic API schema synthesis.",
    taskClass: "backend_implementation",
    defaultMaxTokens: 512,
    cases: [
      {
        id: "case-json-health",
        title: "Healthcheck JSON",
        prompt: 'Return a JSON object with keys "status" and "version".',
        systemPrompt: "Return valid JSON only.",
        assertions: [
          { type: "json_object", requiredKeys: ["status", "version"] },
          { type: "min_chars", value: 20 },
          { type: "max_latency_ms", value: 10_000 },
        ],
      },
    ],
    ...overrides,
  };
}

describe("v2.2.0 core multi-model prompt benchmark suite", () => {
  describe("built-in suites & canonical task classes", () => {
    it("preserves all 11 canonical TaskClass IDs untouched and maps built-ins strictly onto them", () => {
      expect(CANONICAL_TASK_CLASSES).toHaveLength(11);
      expect(CANONICAL_TASK_CLASSES).toEqual([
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
      ]);

      const canonicalSet = new Set<string>(CANONICAL_TASK_CLASSES);
      const assertionSet = new Set<string>(BENCHMARK_ASSERTION_TYPES);

      expect(BUILTIN_BENCHMARK_SUITES).toHaveLength(BENCHMARK_SUITE_IDS.length);
      expect(Object.isFrozen(BUILTIN_BENCHMARK_SUITES)).toBe(true);

      for (const suite of BUILTIN_BENCHMARK_SUITES) {
        expect(suite.builtin).toBe(true);
        expect(canonicalSet.has(suite.taskClass)).toBe(true);
        expect(suite.cases.length).toBeGreaterThanOrEqual(3);
        expect(Object.isFrozen(suite)).toBe(true);
        for (const c of suite.cases) {
          expect(Object.isFrozen(c)).toBe(true);
          if (c.taskClass) expect(canonicalSet.has(c.taskClass)).toBe(true);
          expect(c.assertions.length).toBeGreaterThan(0);
          for (const a of c.assertions) {
            expect(assertionSet.has(a.type)).toBe(true);
            // Re-validate every built-in assertion through the strict declarative validator.
            expect(() => validateBenchmarkAssertion(a, FAKE_HOME)).not.toThrow();
          }
        }
      }
    });

    it("lists zero-prompt suite summaries and clones built-in suites defensively", () => {
      const summaries = listBuiltinBenchmarkSuites(FAKE_HOME);
      expect(summaries.map((s) => s.id)).toEqual([...BENCHMARK_SUITE_IDS]);

      for (const summary of summaries) {
        const serialized = JSON.stringify(summary);
        expect(serialized).not.toContain("allowRequest");
        expect(serialized).not.toContain("mergeIntervals");
        expect(serialized).not.toContain("OOMKilled");
        expect(summary.caseCount).toBe(summary.cases.length);
        for (const c of summary.cases) {
          expect("prompt" in (c as unknown as Record<string, unknown>)).toBe(false);
          expect("systemPrompt" in (c as unknown as Record<string, unknown>)).toBe(false);
          expect("assertions" in (c as unknown as Record<string, unknown>)).toBe(false);
          expect(c.promptChars).toBeGreaterThan(30);
          expect(c.assertionCount).toBe(c.assertionTypes.length);
        }
      }

      const cloned = getBuiltinBenchmarkSuite("coding_correctness");
      expect(cloned).not.toBeNull();
      if (cloned) {
        cloned.name = "Mutated";
        cloned.cases[0].prompt = "Mutated prompt";
        cloned.cases[0].assertions.push({ type: "min_chars", value: 1 });
      }
      const fresh = getBuiltinBenchmarkSuite("coding_correctness");
      expect(fresh?.name).toBe("Coding Correctness");
      expect(fresh?.cases[0].prompt).toContain("allowRequest");
      expect(fresh?.cases[0].assertions).toHaveLength(5);

      expect(getBuiltinBenchmarkSuite("nonexistent")).toBeNull();
      expect(getBuiltinBenchmarkSuite("__proto__")).toBeNull();
      expect(getBuiltinBenchmarkSuite("constructor")).toBeNull();
    });
  });

  describe("declarative assertion validation & prototype-pollution rejection", () => {
    it("accepts all 5 declarative assertion types and deduplicates json_object requiredKeys", () => {
      expect(validateBenchmarkAssertion({ type: "contains", value: "return" })).toEqual({
        type: "contains",
        value: "return",
      });
      expect(
        validateBenchmarkAssertion({ type: "not_contains", value: "eval(", caseSensitive: false }),
      ).toEqual({
        type: "not_contains",
        value: "eval(",
        caseSensitive: false,
      });
      expect(
        validateBenchmarkAssertion({
          type: "json_object",
          requiredKeys: ["status", "status", "version"],
        }),
      ).toEqual({
        type: "json_object",
        requiredKeys: ["status", "version"],
      });
      expect(validateBenchmarkAssertion({ type: "json_object" })).toEqual({ type: "json_object" });
      expect(validateBenchmarkAssertion({ type: "min_chars", value: 1 })).toEqual({
        type: "min_chars",
        value: 1,
      });
      expect(
        validateBenchmarkAssertion({ type: "min_chars", value: MAX_BENCHMARK_MIN_CHARS }),
      ).toEqual({
        type: "min_chars",
        value: MAX_BENCHMARK_MIN_CHARS,
      });
      expect(
        validateBenchmarkAssertion({ type: "max_latency_ms", value: MAX_BENCHMARK_LATENCY_MS }),
      ).toEqual({
        type: "max_latency_ms",
        value: MAX_BENCHMARK_LATENCY_MS,
      });
    });

    it("rejects regex, eval, function, script, shell, host-path, and unknown assertion fields with HTTP 400", () => {
      const forbiddenPayloads: unknown[] = [
        { type: "regex", value: "^ok$" },
        { type: "regex", pattern: "^ok$" },
        { type: "eval", value: "1 + 1" },
        { type: "function", value: "() => true" },
        { type: "script", value: "process.exit(1)" },
        { type: "contains", value: "ok", regex: "/ok/" },
        { type: "contains", value: "ok", regexp: "ok" },
        { type: "contains", value: "ok", pattern: "ok" },
        { type: "contains", value: "ok", fn: "() => true" },
        { type: "contains", value: "ok", eval: "true" },
        { type: "contains", value: "ok", command: "ls" },
        { type: "contains", value: "ok", shell: "/bin/sh" },
        { type: "contains", value: "ok", exec: "id" },
        { type: "contains", value: "ok", predicate: "x => x" },
        { type: "contains", value: "ok", cwd: "/tmp" },
        { type: "contains", value: "ok", path: "/etc/passwd" },
        { type: "contains", value: "ok", extraField: 123 },
        { type: "contains", value: "" },
        { type: "contains", value: "bad\x00char" },
        { type: "contains", value: "x".repeat(513) },
        { type: "contains", value: "ok", caseSensitive: "false" },
        { type: "json_object", requiredKeys: "status" },
        {
          type: "json_object",
          requiredKeys: Array.from({ length: MAX_BENCHMARK_REQUIRED_KEYS + 1 }, (_, i) => `k${i}`),
        },
        { type: "json_object", requiredKeys: ["bad key with space"] },
        { type: "json_object", requiredKeys: ["../escape"] },
        { type: "min_chars", value: 0 },
        { type: "min_chars", value: 12.5 },
        { type: "min_chars", value: MAX_BENCHMARK_MIN_CHARS + 1 },
        { type: "max_latency_ms", value: 0 },
        { type: "max_latency_ms", value: Number.NaN },
        { type: "max_latency_ms", value: MAX_BENCHMARK_LATENCY_MS + 1 },
        "not-an-object",
        null,
        [],
      ];

      for (const payload of forbiddenPayloads) {
        let caught: unknown;
        try {
          validateBenchmarkAssertion(payload, FAKE_HOME);
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(BenchmarkValidationError);
        expect((caught as BenchmarkValidationError).statusCode).toBe(400);
      }
    });

    it("rejects prototype-pollution keys across assertions, requiredKeys, custom suites, and requests without polluting Object.prototype", () => {
      const protoAssertion = JSON.parse(
        '{"__proto__":{"polluted":true},"type":"contains","value":"ok"}',
      );
      const ctorAssertion = JSON.parse('{"constructor":{"x":1},"type":"contains","value":"ok"}');
      const protoPropAssertion = JSON.parse('{"prototype":{"x":1},"type":"contains","value":"ok"}');

      const nullProtoObj = Object.create(null) as Record<string, unknown>;
      nullProtoObj.type = "contains";
      nullProtoObj.value = "ok";
      Object.defineProperty(nullProtoObj, "__proto__", {
        value: { evil: true },
        enumerable: true,
        configurable: true,
      });

      for (const bad of [protoAssertion, ctorAssertion, protoPropAssertion, nullProtoObj]) {
        expect(() => validateBenchmarkAssertion(bad, FAKE_HOME)).toThrow(BenchmarkValidationError);
      }

      for (const badKey of ["__proto__", "constructor", "prototype", "CONSTRUCTOR"]) {
        expect(() =>
          validateBenchmarkAssertion({ type: "json_object", requiredKeys: [badKey] }, FAKE_HOME),
        ).toThrow(BenchmarkValidationError);
      }

      const protoSuite = JSON.parse(
        `{"__proto__":{"polluted":true},"id":"my-suite","taskClass":"backend_implementation","cases":[{"id":"c1","prompt":"hello","assertions":[{"type":"min_chars","value":5}]}]}`,
      );
      expect(() => validateCustomBenchmarkSuite(protoSuite, FAKE_HOME)).toThrow(
        BenchmarkValidationError,
      );

      const protoReq = JSON.parse('{"__proto__":{"polluted":true},"suiteId":"coding_correctness"}');
      expect(() => planBenchmarkRun({ accounts: makeMixedPool(), request: protoReq })).toThrow(
        BenchmarkValidationError,
      );

      // Verify Object.prototype remains pristine.
      expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    });

    it("never echoes sensitive unknown key names in validation error messages", () => {
      const secretKey = joinChunks(["sk-", "live1234", "abcd5678", "efgh9012"]);
      const payload: Record<string, unknown> = {
        type: "contains",
        value: "ok",
        [secretKey]: true,
      };
      let message = "";
      try {
        validateBenchmarkAssertion(payload, FAKE_HOME);
      } catch (err) {
        message = (err as Error).message;
      }
      expect(message).toContain("supplied");
      expect(message).not.toContain(secretKey);
      expect(message).not.toContain("live1234");
    });
  });

  describe("custom suite validation & hard caps", () => {
    it("validates custom suites, scrubs PII in titles/descriptions, and enforces all bounds", () => {
      const secret = joinChunks(["ghp_", "98765432", "abcdef12", "34567890"]);
      const suite = validateCustomBenchmarkSuite(
        makeValidCustomSuite({
          name: `\x1b[31mSuite for ${FAKE_HOME}/repo ${secret}\x1b[0m`,
          description: `Owned by alex@example.com at ${FAKE_HOME}/notes`,
          cases: [
            {
              id: "c-1",
              title: `Check ${FAKE_HOME}/secret`,
              prompt: "Write a clean function.",
              taskClass: "adversarial_code_review",
              maxTokens: 1024,
              assertions: [{ type: "min_chars", value: 10 }],
            },
          ],
        }),
        FAKE_HOME,
      );

      expect(suite.builtin).toBe(false);
      expect(suite.name).not.toContain("\x1b");
      expect(suite.name).not.toContain(FAKE_HOME);
      expect(suite.name).not.toContain("alexsample");
      expect(suite.name).not.toContain(secret);
      expect(suite.description).not.toContain("alex@example.com");
      expect(suite.cases[0].title).not.toContain(FAKE_HOME);
      expect(suite.cases[0].taskClass).toBe("adversarial_code_review");
      expect(suite.cases[0].maxTokens).toBe(1024);

      // Reserved built-in IDs rejected
      expect(() =>
        validateCustomBenchmarkSuite(makeValidCustomSuite({ id: "coding_correctness" }), FAKE_HOME),
      ).toThrow(BenchmarkValidationError);

      // Invalid TaskClass rejected
      expect(() =>
        validateCustomBenchmarkSuite(
          makeValidCustomSuite({ taskClass: "not_a_canonical_class" }),
          FAKE_HOME,
        ),
      ).toThrow(BenchmarkValidationError);

      // Duplicate case IDs rejected
      expect(() =>
        validateCustomBenchmarkSuite(
          makeValidCustomSuite({
            cases: [
              { id: "dup", prompt: "One", assertions: [{ type: "min_chars", value: 1 }] },
              { id: "dup", prompt: "Two", assertions: [{ type: "min_chars", value: 1 }] },
            ],
          }),
          FAKE_HOME,
        ),
      ).toThrow(BenchmarkValidationError);

      // Exceeding MAX_BENCHMARK_CASES rejected
      const tooManyCases = Array.from({ length: MAX_BENCHMARK_CASES + 1 }, (_, i) => ({
        id: `case-${i}`,
        prompt: "Prompt text",
        assertions: [{ type: "min_chars", value: 1 }],
      }));
      expect(() =>
        validateCustomBenchmarkSuite(makeValidCustomSuite({ cases: tooManyCases }), FAKE_HOME),
      ).toThrow(BenchmarkValidationError);

      // Prompt & systemPrompt length caps + assertion count cap + maxTokens bounds
      expect(() =>
        validateBenchmarkCase(
          {
            id: "long-prompt",
            prompt: "a".repeat(MAX_BENCHMARK_PROMPT_CHARS + 1),
            assertions: [{ type: "min_chars", value: 1 }],
          },
          "backend_implementation",
        ),
      ).toThrow(BenchmarkValidationError);

      expect(() =>
        validateBenchmarkCase(
          {
            id: "long-sys",
            prompt: "ok",
            systemPrompt: "s".repeat(MAX_BENCHMARK_SYSTEM_PROMPT_CHARS + 1),
            assertions: [{ type: "min_chars", value: 1 }],
          },
          "backend_implementation",
        ),
      ).toThrow(BenchmarkValidationError);

      expect(() =>
        validateBenchmarkCase(
          {
            id: "too-many-asserts",
            prompt: "ok",
            assertions: Array.from({ length: MAX_BENCHMARK_ASSERTIONS_PER_CASE + 1 }, () => ({
              type: "min_chars",
              value: 1,
            })),
          },
          "backend_implementation",
        ),
      ).toThrow(BenchmarkValidationError);

      expect(() =>
        validateBenchmarkCase(
          {
            id: "bad-max-tokens-low",
            prompt: "ok",
            maxTokens: BENCHMARK_MAX_TOKENS_MIN - 1,
            assertions: [{ type: "min_chars", value: 1 }],
          },
          "backend_implementation",
        ),
      ).toThrow(BenchmarkValidationError);

      expect(() =>
        validateBenchmarkCase(
          {
            id: "bad-max-tokens-high",
            prompt: "ok",
            maxTokens: BENCHMARK_MAX_TOKENS_MAX + 1,
            assertions: [{ type: "min_chars", value: 1 }],
          },
          "backend_implementation",
        ),
      ).toThrow(BenchmarkValidationError);

      // resolveBenchmarkSuite defaults & mutual exclusion
      expect(resolveBenchmarkSuite({}).id).toBe("coding_correctness");
      expect(() =>
        resolveBenchmarkSuite({
          suiteId: "coding_correctness",
          customSuite: makeValidCustomSuite(),
        }),
      ).toThrow(BenchmarkValidationError);
      expect(() => resolveBenchmarkSuite({ suiteId: "unknown_suite" })).toThrow(
        BenchmarkValidationError,
      );
    });
  });

  describe("target parsing: Ollama `:`, OpenRouter `/`, colon account IDs, and hostile inputs", () => {
    it("parses Ollama tags, OpenRouter slash models, colon account IDs, and structured objects without corruption", () => {
      const known = new Set(["ollama-local", "claude-primary", "openai:prod", "team:claude"]);

      expect(parseBenchmarkTarget("ollama:qwen2.5-coder:32b", { knownAccountIds: known })).toEqual({
        raw: "ollama:qwen2.5-coder:32b",
        kind: "provider_model",
        provider: "local",
        adapterHint: "ollama",
        modelId: "qwen2.5-coder:32b",
      });

      expect(parseBenchmarkTarget("local:llama3.2:latest", { knownAccountIds: known })).toEqual({
        raw: "local:llama3.2:latest",
        kind: "provider_model",
        provider: "local",
        modelId: "llama3.2:latest",
      });

      expect(parseBenchmarkTarget("qwen2.5-coder:32b", { knownAccountIds: known })).toEqual({
        raw: "qwen2.5-coder:32b",
        kind: "model",
        modelId: "qwen2.5-coder:32b",
      });

      expect(
        parseBenchmarkTarget("ollama-local:qwen2.5-coder:32b", { knownAccountIds: known }),
      ).toEqual({
        raw: "ollama-local:qwen2.5-coder:32b",
        kind: "account_model",
        accountId: "ollama-local",
        modelId: "qwen2.5-coder:32b",
      });

      expect(
        parseBenchmarkTarget("openrouter:anthropic/claude-3.5-sonnet", { knownAccountIds: known }),
      ).toEqual({
        raw: "openrouter:anthropic/claude-3.5-sonnet",
        kind: "provider_model",
        provider: "openrouter",
        modelId: "anthropic/claude-3.5-sonnet",
      });

      expect(
        parseBenchmarkTarget("openrouter:deepseek/deepseek-r1:free", { knownAccountIds: known }),
      ).toEqual({
        raw: "openrouter:deepseek/deepseek-r1:free",
        kind: "provider_model",
        provider: "openrouter",
        modelId: "deepseek/deepseek-r1:free",
      });

      expect(
        parseBenchmarkTarget("anthropic/claude-3.5-sonnet", { knownAccountIds: known }),
      ).toEqual({
        raw: "anthropic/claude-3.5-sonnet",
        kind: "model",
        modelId: "anthropic/claude-3.5-sonnet",
      });

      expect(parseBenchmarkTarget("deepseek/deepseek-r1:free", { knownAccountIds: known })).toEqual(
        {
          raw: "deepseek/deepseek-r1:free",
          kind: "model",
          modelId: "deepseek/deepseek-r1:free",
        },
      );

      // Colon-containing account IDs (exact match and <accountId>:<modelId>)
      expect(parseBenchmarkTarget("openai:prod", { knownAccountIds: known })).toEqual({
        raw: "openai:prod",
        kind: "account",
        accountId: "openai:prod",
      });
      expect(parseBenchmarkTarget("openai:prod:gpt-5.4", { knownAccountIds: known })).toEqual({
        raw: "openai:prod:gpt-5.4",
        kind: "account_model",
        accountId: "openai:prod",
        modelId: "gpt-5.4",
      });
      expect(
        parseBenchmarkTarget("team:claude:claude-sonnet-4-6", { knownAccountIds: known }),
      ).toEqual({
        raw: "team:claude:claude-sonnet-4-6",
        kind: "account_model",
        accountId: "team:claude",
        modelId: "claude-sonnet-4-6",
      });

      // Structured target objects
      expect(parseBenchmarkTarget({ provider: "ollama", modelId: "qwen2.5-coder:32b" })).toEqual({
        raw: "ollama:qwen2.5-coder:32b",
        kind: "provider_model",
        provider: "local",
        adapterHint: "ollama",
        modelId: "qwen2.5-coder:32b",
      });
      expect(
        parseBenchmarkTarget({
          provider: "openrouter",
          modelId: "anthropic/claude-3.5-sonnet",
        }),
      ).toEqual({
        raw: "openrouter:anthropic/claude-3.5-sonnet",
        kind: "provider_model",
        provider: "openrouter",
        modelId: "anthropic/claude-3.5-sonnet",
      });
    });

    it("rejects prototype segments, paths, secrets, emails, UUIDs, control chars, and invalid target objects", () => {
      const fakeSecret = joinChunks(["sk-", "proj-1234", "567890ab", "cdef1234"]);
      const fakeUuid = joinChunks(["550e8400", "e29b", "41d4", "a716", "446655440000"], "-");
      const fakeHex = joinChunks(["deadbeef", "cafebabe", "01234567", "89abcdef"]);

      const badTargets: unknown[] = [
        "",
        "   ",
        " ".repeat(300),
        "a".repeat(129),
        "openai:gpt-5.4\n",
        "openai gpt-5.4",
        "__proto__",
        "constructor",
        "prototype",
        "openai:__proto__",
        "constructor:gpt-5.4",
        "prototype:32b",
        "foo/__proto__",
        "foo/constructor",
        "../etc/passwd",
        "openrouter:../secret",
        "/Users/alexsample/model",
        "Users/alexsample/model",
        "etc/passwd",
        "file:///etc/passwd",
        "file:model",
        "a/b/c/d/e",
        "alex@example.com",
        `openai:${fakeSecret}`,
        fakeUuid,
        fakeHex,
        "alexsample-acct",
        "openai:",
        ":gpt-5.4",
        {},
        { provider: "invalid-provider" },
        { provider: "openai\n" },
        JSON.parse('{"__proto__":{"polluted":true},"provider":"openai"}'),
        { provider: "openai", cwd: "/tmp" },
      ];

      for (const bad of badTargets) {
        expect(
          () => parseBenchmarkTarget(bad as string, { homeDir: FAKE_HOME }),
          `expected ${JSON.stringify(bad)} to throw`,
        ).toThrow(BenchmarkValidationError);
      }
    });
  });

  describe("target resolution & zero-burn planning", () => {
    it("auto-selects family-diverse targets up to maxTargets and keeps inputs completely unmutated", () => {
      const frozenPool = deepFreeze(makeMixedPool());
      const frozenRequest = deepFreeze({
        suiteId: "coding_correctness",
        trustTier: "private" as const,
        dryRun: true,
        recordCalibration: true,
      });

      const plan = planBenchmarkRun({
        accounts: frozenPool,
        request: frozenRequest,
        nowMs: NOW_MS,
        homeDir: FAKE_HOME,
      });

      expect(plan.schemaVersion).toBe(1);
      expect(plan.dryRun).toBe(true);
      expect(plan.recordCalibration).toBe(true);
      expect(plan.targets).toHaveLength(DEFAULT_BENCHMARK_TARGETS_LIMIT);

      // One top model per distinct family: anthropic, openai, google, open_weights.
      const families = new Set(plan.targets.map((t) => t.family));
      expect(families).toEqual(new Set(["anthropic", "openai", "google", "open_weights"]));

      expect(plan.totalInvocations).toBe(plan.targets.length * plan.suite.caseCount);
      expect(plan.estimatedTotalTokens).toBe(
        plan.estimatedPromptTokens + plan.estimatedCompletionTokens,
      );
      expect(plan.advisories.some((a) => a.includes("Dry-run"))).toBe(true);

      // Zero prompt text anywhere in the plan JSON
      const planJson = JSON.stringify(plan);
      expect(planJson).not.toContain("allowRequest");
      expect(planJson).not.toContain("mergeIntervals");
      expect(planJson).not.toContain("Return clean, self-contained TypeScript");
    });

    it("resolves explicit Ollama `:`, OpenRouter `/`, colon account IDs, custom catalogs, and deduplicates duplicates", () => {
      const pool = [
        ...makeMixedPool(),
        makeAccount({
          id: "openai:prod",
          label: "OpenAI Prod",
          provider: "openai",
          billingKind: "api_payg",
          models: ["gpt-5.4"],
          quota: { capturedAt: new Date(NOW_MS).toISOString(), source: "mock", windows: [] },
        }),
      ];
      const customCatalog: Record<string, ModelSpec> = {
        "qwen2.5-coder:32b": {
          id: "qwen2.5-coder:32b",
          displayName: "Qwen 2.5 Coder 32B",
          provider: "local",
          family: "open_weights",
          contextWindow: 128_000,
          capabilities: ["tool_use"],
          paygBlendedCostPer1M: 0,
          latencyTier: 2,
        },
        "anthropic/claude-3.5-sonnet": {
          id: "anthropic/claude-3.5-sonnet",
          displayName: "Claude 3.5 Sonnet (OR)",
          provider: "openrouter",
          family: "anthropic",
          contextWindow: 200_000,
          capabilities: ["tool_use"],
          paygBlendedCostPer1M: 6.0,
          latencyTier: 2,
        },
      };

      const plan = planBenchmarkRun({
        accounts: pool,
        customModelCatalog: customCatalog,
        customBenchmarkPriors: {
          "qwen2.5-coder:32b": { backend_implementation: 0.91 },
        },
        request: {
          suiteId: "coding_correctness",
          targets: [
            "ollama:qwen2.5-coder:32b",
            "qwen2.5-coder:32b", // duplicate of ollama-local::qwen2.5-coder:32b
            "openrouter:anthropic/claude-3.5-sonnet",
            "openrouter:deepseek/deepseek-r1:free",
            "openai:prod:gpt-5.4",
          ],
          trustTier: "private",
        },
        nowMs: NOW_MS,
        homeDir: FAKE_HOME,
      });

      expect(plan.targets.map((t) => t.targetKey)).toEqual([
        "ollama-local::qwen2.5-coder:32b",
        "openrouter-payg::anthropic/claude-3.5-sonnet",
        "openrouter-payg::deepseek/deepseek-r1:free",
        "openai:prod::gpt-5.4",
      ]);

      const ollamaTarget = plan.targets.find((t) => t.modelId === "qwen2.5-coder:32b");
      expect(ollamaTarget?.priorEvalScore).toBe(0.91);
      expect(ollamaTarget?.estimatedUsd).toBe(0);
      expect(ollamaTarget?.estimatedAvoidedPaygUsd).toBe(0);

      const orSonnet = plan.targets.find((t) => t.modelId === "anthropic/claude-3.5-sonnet");
      expect(orSonnet?.family).toBe("anthropic");
      expect(orSonnet?.estimatedUsd).toBeGreaterThan(0);
      expect(orSonnet?.estimatedAvoidedPaygUsd).toBe(0);

      expect(plan.disqualified).toHaveLength(1);
      expect(plan.disqualified[0]?.reasonCode).toBe("duplicate_target");
      expect(plan.advisories.some((a) => a.includes("Deduplicated"))).toBe(true);
    });

    it("enforces ZDR, trust tiers, health/cooldowns, concurrency, unsupported models, plan limits, dual-pool isolation, and reservations", () => {
      const futureIso = new Date(NOW_MS + 3_600_000).toISOString();
      const pastIso = new Date(NOW_MS - 60_000).toISOString();

      const pool: AccountRecord[] = [
        makeAccount({
          id: "no-zdr",
          provider: "openrouter",
          billingKind: "api_payg",
          zeroDataRetention: false,
          allowedTrustTiers: ["public", "private", "regulated"],
          models: ["deepseek/deepseek-r1:free"],
          quota: { capturedAt: new Date(NOW_MS).toISOString(), source: "mock", windows: [] },
        }),
        makeAccount({
          id: "public-only",
          provider: "openai",
          billingKind: "api_payg",
          zeroDataRetention: true,
          allowedTrustTiers: ["public"],
          models: ["gpt-5-mini"],
          quota: { capturedAt: new Date(NOW_MS).toISOString(), source: "mock", windows: [] },
        }),
        makeAccount({
          id: "busy-acct",
          provider: "openai",
          billingKind: "api_payg",
          maxConcurrency: 2,
          activeTasks: 2,
          models: ["gpt-5.4"],
          quota: { capturedAt: new Date(NOW_MS).toISOString(), source: "mock", windows: [] },
        }),
        makeAccount({
          id: "cooldown-active",
          provider: "google",
          billingKind: "api_payg",
          health: "throttled_burst",
          cooldownUntil: futureIso,
          models: ["gemini-2.5-pro"],
          quota: { capturedAt: new Date(NOW_MS).toISOString(), source: "mock", windows: [] },
        }),
        makeAccount({
          id: "cooldown-expired",
          provider: "google",
          billingKind: "api_payg",
          health: "throttled_burst",
          cooldownUntil: pastIso,
          models: ["gemini-2.5-flash"],
          quota: { capturedAt: new Date(NOW_MS).toISOString(), source: "mock", windows: [] },
        }),
        makeAccount({
          id: "claude-sub-1",
          provider: "anthropic",
          planGroup: "shared-org",
          billingKind: "subscription",
          health: "throttled_burst",
          cooldownUntil: futureIso,
          models: ["claude-sonnet-4-6"],
        }),
        makeAccount({
          id: "claude-sub-2",
          provider: "anthropic",
          planGroup: "shared-org",
          billingKind: "subscription",
          health: "healthy",
          models: ["claude-sonnet-4-6"],
          unsupportedModels: ["claude-opus-4-6"],
        }),
        makeAccount({
          id: "agy-dual",
          provider: "antigravity",
          planGroup: "agy-org",
          billingKind: "subscription",
          models: ["gemini-4-neon-high", "claude-sonnet-4-6"],
          quotaPools: {
            gemini: { modelPatterns: ["gemini-*"] },
            "3p": { modelPatterns: ["claude-*"] },
          },
          quota: {
            capturedAt: new Date(NOW_MS).toISOString(),
            source: "mock",
            windows: [
              {
                kind: "burst_5h",
                poolId: "gemini",
                remainingFraction: 0.75,
                windowDurationMs: 5 * 3_600_000,
                resetsAt: futureIso,
              },
              {
                kind: "burst_5h",
                poolId: "3p",
                remainingFraction: 0.01, // exhausted!
                windowDurationMs: 5 * 3_600_000,
                resetsAt: futureIso,
              },
            ],
          },
        }),
      ];

      // Regulated trust tier implicitly requires ZDR!
      const res = resolveBenchmarkTargets(
        pool,
        [
          "no-zdr:deepseek/deepseek-r1:free",
          "public-only:gpt-5-mini",
          "busy-acct:gpt-5.4",
          "cooldown-active:gemini-2.5-pro",
          "cooldown-expired:gemini-2.5-flash",
          "claude-sub-2:claude-sonnet-4-6",
          "agy-dual:claude-sonnet-4-6",
          "agy-dual:gemini-4-neon-high",
          { accountId: "missing-account", modelId: "gpt-5.4" },
          { provider: "custom", modelId: "my-model" },
        ],
        {
          taskClass: "backend_implementation",
          trustTier: "regulated",
          respectPlanLimits: true,
          nowMs: NOW_MS,
          homeDir: FAKE_HOME,
        },
      );

      // Only cooldown-expired and agy-dual:gemini-4-neon-high survive!
      expect(res.targets.map((t) => t.targetKey)).toEqual([
        "cooldown-expired::gemini-2.5-flash",
        "agy-dual::gemini-4-neon-high",
      ]);

      const reasonBySpec = new Map(res.disqualified.map((d) => [d.requestedSpec, d.reasonCode]));
      expect(reasonBySpec.get("no-zdr:deepseek/deepseek-r1:free")).toBe("zero_retention_required");
      expect(reasonBySpec.get("public-only:gpt-5-mini")).toBe("trust_tier_denied");
      expect(reasonBySpec.get("busy-acct:gpt-5.4")).toBe("concurrency_full");
      expect(reasonBySpec.get("cooldown-active:gemini-2.5-pro")).toBe("health_unavailable");
      expect(reasonBySpec.get("claude-sub-2:claude-sonnet-4-6")).toBe("plan_limit_reached");
      expect(reasonBySpec.get("agy-dual:claude-sonnet-4-6")).toBe("burst_exhausted");
      expect(reasonBySpec.get("missing-account:gpt-5.4")).toBe("account_not_found");
      expect(reasonBySpec.get("custom:my-model")).toBe("provider_not_found");

      // Disabling respectPlanLimits unlocks claude-sub-2 while keeping unsupportedModels blocked.
      const unlocked = resolveBenchmarkTargets(
        pool,
        ["claude-sub-2:claude-sonnet-4-6", "claude-sub-2:claude-opus-4-6"],
        {
          taskClass: "backend_implementation",
          trustTier: "private",
          respectPlanLimits: false,
          nowMs: NOW_MS,
        },
      );
      expect(unlocked.targets.map((t) => t.targetKey)).toEqual(["claude-sub-2::claude-sonnet-4-6"]);
      expect(unlocked.disqualified[0]?.reasonCode).toBe("model_unsupported");

      // QuotaReservationBook draining remaining headroom triggers burst_exhausted.
      const reservations = new QuotaReservationBook();
      reservations.reserve("agy-dual", { burst_5h: 0.74 }, 60_000, NOW_MS, "gemini");
      const reservedRes = resolveBenchmarkTargets(pool, ["agy-dual:gemini-4-neon-high"], {
        taskClass: "backend_implementation",
        quotaReservations: reservations,
        nowMs: NOW_MS,
      });
      expect(reservedRes.targets).toHaveLength(0);
      expect(reservedRes.disqualified[0]?.reasonCode).toBe("burst_exhausted");
    });

    it("enforces guardrail reserve floors (including exact 14% IEEE-754 boundary) and hard spend blocks", () => {
      const futureIso = new Date(NOW_MS + 3_600_000).toISOString();
      const cloudLow = makeAccount({
        id: "claude-low",
        provider: "anthropic",
        billingKind: "subscription",
        models: ["claude-sonnet-4-6"],
        quota: {
          capturedAt: new Date(NOW_MS).toISOString(),
          source: "mock",
          windows: [
            {
              kind: "burst_5h",
              remainingFraction: 0.14, // 0.14 * 100 === 14.000000000000002 in IEEE-754!
              windowDurationMs: 5 * 3_600_000,
              resetsAt: futureIso,
            },
          ],
        },
      });
      const localFree = makeAccount({
        id: "ollama-local",
        provider: "local",
        billingKind: "local_free",
        adapterKind: "ollama",
        models: ["qwen2.5-coder:32b"],
        quota: { capturedAt: new Date(NOW_MS).toISOString(), source: "mock", windows: [] },
      });

      const reserveGuardrails: GuardrailsConfig = {
        schemaVersion: 1,
        enabled: true,
        defaultReserveFloorPct: 14,
        onBudgetExceeded: "warn",
      };

      // Non-interactive arena traffic hits the 14% reserve floor cleanly; local_free stays exempt.
      const arenaPlan = planBenchmarkRun({
        accounts: [cloudLow, localFree],
        guardrailsConfig: reserveGuardrails,
        request: {
          suiteId: "fast_triage_latency",
          targets: ["claude-low:claude-sonnet-4-6", "ollama:qwen2.5-coder:32b"],
          trafficClass: "arena",
        },
        nowMs: NOW_MS,
      });
      expect(arenaPlan.targets.map((t) => t.accountId)).toEqual(["ollama-local"]);
      expect(arenaPlan.disqualified[0]?.reasonCode).toBe("guardrail_reserve_floor");
      expect(arenaPlan.guardrailSummary).toContain("reserve floor");
      expect(arenaPlan.guardrailBlocked).toBe(false);

      // Interactive traffic is exempt from reserve floor!
      const interactivePlan = planBenchmarkRun({
        accounts: [cloudLow],
        guardrailsConfig: reserveGuardrails,
        request: {
          suiteId: "fast_triage_latency",
          targets: ["claude-low:claude-sonnet-4-6"],
          trafficClass: "interactive",
        },
        nowMs: NOW_MS,
      });
      expect(interactivePlan.targets.map((t) => t.accountId)).toEqual(["claude-low"]);

      // Hard spend breach under block_non_free blocks cloud accounts and sets guardrailBlocked=true when 0 survive.
      const hardBudgetGuardrails: GuardrailsConfig = {
        schemaVersion: 1,
        enabled: true,
        hardDailyUsd: 10,
        onBudgetExceeded: "block_non_free",
      };
      const blockedPlan = planBenchmarkRun({
        accounts: [cloudLow],
        guardrailsConfig: hardBudgetGuardrails,
        currentSpend: { dailyUsd: 12.5, monthlyUsd: 50 },
        request: { suiteId: "fast_triage_latency", targets: ["claude-low:claude-sonnet-4-6"] },
        nowMs: NOW_MS,
      });
      expect(blockedPlan.targets).toHaveLength(0);
      expect(blockedPlan.guardrailBlocked).toBe(true);
      expect(blockedPlan.disqualified[0]?.reasonCode).toBe("guardrail_budget_blocked");
      expect(blockedPlan.guardrailSummary).toContain("block_non_free");

      // Exceeding MAX_BENCHMARK_TARGETS rejected.
      const thirteenTargets = Array.from({ length: MAX_BENCHMARK_TARGETS + 1 }, () => "openai");
      expect(() =>
        planBenchmarkRun({
          accounts: makeMixedPool(),
          request: { targets: thirteenTargets },
          nowMs: NOW_MS,
        }),
      ).toThrow(BenchmarkValidationError);
    });

    it("fills auto-selection across distinct accounts (pass 2) and distinct models on one account (pass 3), and plans customSuite with zero prompt leakage", () => {
      const twoAccountPool: AccountRecord[] = [
        makeAccount({
          id: "claude-a",
          provider: "anthropic",
          models: ["claude-opus-4-6", "claude-sonnet-4-6"],
        }),
        makeAccount({
          id: "claude-b",
          provider: "anthropic",
          models: ["claude-sonnet-4-6", "claude-haiku-4-5"],
        }),
      ];

      // 4 slots across 1 family and 2 accounts: pass 1 picks top family, pass 2 picks distinct account, pass 3 fills remaining (account, model) pairs.
      const auto = resolveBenchmarkTargets(twoAccountPool, undefined, {
        taskClass: "backend_implementation",
        maxTargets: 4,
        nowMs: NOW_MS,
      });
      expect(auto.targets).toHaveLength(4);
      expect(new Set(auto.targets.map((t) => t.targetKey)).size).toBe(4);
      expect(new Set(auto.targets.map((t) => t.accountId))).toEqual(
        new Set(["claude-a", "claude-b"]),
      );

      // Custom suite end-to-end plan: zero prompt or systemPrompt leakage in plan JSON or CLI text.
      const customPlan = planBenchmarkRun({
        accounts: twoAccountPool,
        request: {
          customSuite: makeValidCustomSuite({
            cases: [
              {
                id: "secret-prompt-case",
                title: "Custom Check",
                prompt: "TOP_SECRET_CUSTOM_PROMPT_BODY_9911",
                systemPrompt: "TOP_SECRET_CUSTOM_SYSTEM_PROMPT_8822",
                assertions: [{ type: "contains", value: "ok" }],
              },
            ],
          }),
          maxTargets: 1,
        },
        nowMs: NOW_MS,
        homeDir: FAKE_HOME,
      });

      expect(customPlan.suite.builtin).toBe(false);
      expect(customPlan.suite.id).toBe("custom-api-suite");
      expect(customPlan.suite.cases[0]?.promptChars).toBe(
        "TOP_SECRET_CUSTOM_PROMPT_BODY_9911".length,
      );
      const customPlanJson = JSON.stringify(customPlan);
      const customPlanText = formatBenchmarkPlanText(customPlan, FAKE_HOME);
      for (const blob of [customPlanJson, customPlanText]) {
        expect(blob).not.toContain("TOP_SECRET_CUSTOM_PROMPT_BODY_9911");
        expect(blob).not.toContain("TOP_SECRET_CUSTOM_SYSTEM_PROMPT_8822");
      }
    });
  });

  describe("deterministic case grading (`gradeBenchmarkCaseResponse`)", () => {
    it("grades all 5 declarative assertion types, fenced JSON, partial scores, and latency edges", () => {
      const testCase: BenchmarkCaseSpec = deepFreeze({
        id: "grade-all-5",
        title: "All 5 Declarative Assertions",
        taskClass: "bug_triage_debugging",
        prompt: "Return JSON.",
        assertions: [
          { type: "contains", value: "Severity", caseSensitive: false },
          { type: "not_contains", value: "DROP TABLE", caseSensitive: false },
          { type: "json_object", requiredKeys: ["severity", "fix"] },
          { type: "min_chars", value: 30 },
          { type: "max_latency_ms", value: 1_500 },
        ],
      });

      const fencedJson =
        '```json\r\n{"severity":"high","fix":"use Object.hasOwn for constructor"}\r\n```';
      const passGrade = gradeBenchmarkCaseResponse(testCase, fencedJson, 1_500);
      expect(passGrade.passed).toBe(true);
      expect(passGrade.qualityScore).toBe(1);
      expect(passGrade.passedAssertions).toBe(5);
      expect(passGrade.totalAssertions).toBe(5);
      expect(passGrade.responseChars).toBe(fencedJson.length);

      // Slow latency + forbidden phrase -> 3/5 = 0.6
      const partialJson = '{"severity":"high","fix":"run drop table now"}';
      const partialGrade = gradeBenchmarkCaseResponse(testCase, partialJson, 1_501);
      expect(partialGrade.passed).toBe(false);
      expect(partialGrade.qualityScore).toBe(0.6);
      expect(partialGrade.passedAssertions).toBe(3);
      expect(partialGrade.assertionOutcomes[1]?.passed).toBe(false);
      expect(partialGrade.assertionOutcomes[4]?.passed).toBe(false);

      // Negative / NaN latency fails max_latency_ms cleanly.
      const badLat = gradeBenchmarkCaseResponse(testCase, fencedJson, Number.NaN);
      expect(badLat.assertionOutcomes[4]?.passed).toBe(false);
      expect(badLat.assertionOutcomes[4]?.detail).toContain("invalid");
    });

    it("rejects JSON arrays, prototype-polluted JSON responses, inherited keys, unvalidated regex assertions, and never leaks raw responses", () => {
      const jsonCase: BenchmarkCaseSpec = {
        id: "json-sec",
        title: "JSON Security",
        prompt: "Return JSON",
        assertions: [
          { type: "json_object", requiredKeys: ["toString", "fix"] },
          { type: "contains", value: "EXPECTED_TOKEN", caseSensitive: true },
        ],
      };

      // Inherited `toString` does NOT satisfy requiredKeys (`Object.hasOwn` required)
      const inheritedGrade = gradeBenchmarkCaseResponse(jsonCase, '{"fix":"EXPECTED_TOKEN"}', 100);
      expect(inheritedGrade.assertionOutcomes[0]?.passed).toBe(false);
      expect(inheritedGrade.assertionOutcomes[0]?.detail).toContain("toString");

      // JSON array rejected
      const arrGrade = gradeBenchmarkCaseResponse(jsonCase, '[{"fix":"ok"}]', 100);
      expect(arrGrade.assertionOutcomes[0]?.passed).toBe(false);

      // Prototype-polluted JSON response rejected (root & nested)
      const rootProtoGrade = gradeBenchmarkCaseResponse(
        jsonCase,
        '{"__proto__":{"polluted":true},"toString":"ok","fix":"ok"}',
        100,
      );
      expect(rootProtoGrade.assertionOutcomes[0]?.passed).toBe(false);
      expect(rootProtoGrade.assertionOutcomes[0]?.detail).toContain("forbidden prototype key");

      const nestedProtoGrade = gradeBenchmarkCaseResponse(
        jsonCase,
        '{"toString":"ok","fix":{"nested":{"constructor":"evil"}}}',
        100,
      );
      expect(nestedProtoGrade.assertionOutcomes[0]?.passed).toBe(false);
      expect(({} as Record<string, unknown>).polluted).toBeUndefined();

      // Zero response leakage: secret + email + path in model output NEVER appears in outcomes.
      const leakedSecret = joinChunks(["sk-", "live-9988", "77665544", "33221100"]);
      const sensitiveResp = `Error at ${FAKE_HOME}/vault for alex@example.com with ${leakedSecret}`;
      const leakGrade = gradeBenchmarkCaseResponse(jsonCase, sensitiveResp, 50);
      const serialized = JSON.stringify(leakGrade);
      expect(serialized).not.toContain(leakedSecret);
      expect(serialized).not.toContain("alex@example.com");
      expect(serialized).not.toContain(FAKE_HOME);
      expect(serialized).not.toContain("EXPECTED_TOKEN");

      // Defense-in-depth: unvalidated regex assertion passed directly throws.
      const maliciousCase = {
        id: "evil",
        title: "Evil",
        prompt: "p",
        assertions: [{ type: "regex", pattern: "(a+)+" }],
      } as unknown as BenchmarkCaseSpec;
      expect(() => gradeBenchmarkCaseResponse(maliciousCase, "aaaa", 10)).toThrow(
        BenchmarkValidationError,
      );

      // Iterative JSON walk rejects >MAX_JSON_INSPECT_NODES cleanly without stack overflow.
      const hugeJson = `{"items":[${Array.from({ length: 10_050 }, () => "{}").join(",")}]}`;
      const hugeGrade = gradeBenchmarkCaseResponse(
        {
          id: "huge-json",
          title: "Huge JSON",
          prompt: "p",
          assertions: [{ type: "json_object" }],
        },
        hugeJson,
        50,
      );
      expect(hugeGrade.passed).toBe(false);
      expect(hugeGrade.assertionOutcomes[0]?.detail).toContain("maximum node inspection limit");
    });
  });

  describe("scoreboard aggregation & calibration observation generation", () => {
    it("ranks targets deterministically, computes p50/p95 latency, handles ties, and builds live calibration observations", () => {
      const plan = planBenchmarkRun({
        accounts: makeMixedPool(),
        request: {
          suiteId: "coding_correctness",
          targets: [
            "claude-primary:claude-sonnet-4-6",
            "codex-primary:gpt-5.4",
            "ollama:qwen2.5-coder:32b",
          ],
          dryRun: false,
          recordCalibration: true,
        },
        nowMs: NOW_MS,
        homeDir: FAKE_HOME,
      });

      const caseResults: BenchmarkCaseResult[] = [
        // claude-sonnet-4-6: 3/3 pass, quality 1.0, latencies [900, 1100, 1300] -> p50=1100
        {
          targetKey: "claude-primary::claude-sonnet-4-6",
          accountId: "claude-primary",
          provider: "anthropic",
          modelId: "claude-sonnet-4-6",
          caseId: "cc-rate-limiter",
          taskClass: "backend_implementation",
          status: "completed",
          passed: true,
          qualityScore: 1,
          latencyMs: 900,
          promptTokens: 120,
          completionTokens: 280,
          totalTokens: 400,
          estimatedUsd: 0,
          assertionOutcomes: [],
        },
        {
          targetKey: "claude-primary::claude-sonnet-4-6",
          accountId: "claude-primary",
          provider: "anthropic",
          modelId: "claude-sonnet-4-6",
          caseId: "cc-merge-intervals",
          taskClass: "backend_implementation",
          status: "completed",
          passed: true,
          qualityScore: 1,
          latencyMs: 1100,
          totalTokens: 500,
          estimatedUsd: 0,
          assertionOutcomes: [],
        },
        {
          targetKey: "claude-primary::claude-sonnet-4-6",
          accountId: "claude-primary",
          provider: "anthropic",
          modelId: "claude-sonnet-4-6",
          caseId: "cc-safe-lookup-bugfix",
          taskClass: "bug_triage_debugging",
          status: "completed",
          passed: true,
          qualityScore: 1,
          latencyMs: 1300,
          totalTokens: 300,
          estimatedUsd: 0,
          assertionOutcomes: [],
        },
        // gpt-5.4: tied quality 1.0 & passRate 1.0, faster p50=600 -> WINS tie-breaker!
        {
          targetKey: "codex-primary::gpt-5.4",
          accountId: "codex-primary",
          provider: "openai",
          modelId: "gpt-5.4",
          caseId: "cc-rate-limiter",
          taskClass: "backend_implementation",
          status: "completed",
          passed: true,
          qualityScore: 1,
          latencyMs: 500,
          totalTokens: 350,
          estimatedUsd: 0,
          assertionOutcomes: [],
        },
        {
          targetKey: "codex-primary::gpt-5.4",
          accountId: "codex-primary",
          provider: "openai",
          modelId: "gpt-5.4",
          caseId: "cc-merge-intervals",
          taskClass: "backend_implementation",
          status: "completed",
          passed: true,
          qualityScore: 1,
          latencyMs: 600,
          totalTokens: 350,
          estimatedUsd: 0,
          assertionOutcomes: [],
        },
        {
          targetKey: "codex-primary::gpt-5.4",
          accountId: "codex-primary",
          provider: "openai",
          modelId: "gpt-5.4",
          caseId: "cc-safe-lookup-bugfix",
          taskClass: "bug_triage_debugging",
          status: "completed",
          passed: true,
          qualityScore: 1,
          latencyMs: 700,
          totalTokens: 200,
          estimatedUsd: 0,
          assertionOutcomes: [],
        },
        // qwen2.5-coder:32b: 1 pass (1.0), 1 partial (0.5), 1 timed_out (0.0) -> avgQuality=0.5, passRate=0.3333
        {
          targetKey: "ollama-local::qwen2.5-coder:32b",
          accountId: "ollama-local",
          provider: "local",
          modelId: "qwen2.5-coder:32b",
          caseId: "cc-rate-limiter",
          taskClass: "backend_implementation",
          status: "completed",
          passed: true,
          qualityScore: 1,
          latencyMs: 1200,
          totalTokens: 450,
          assertionOutcomes: [],
        },
        {
          targetKey: "ollama-local::qwen2.5-coder:32b",
          accountId: "ollama-local",
          provider: "local",
          modelId: "qwen2.5-coder:32b",
          caseId: "cc-merge-intervals",
          taskClass: "backend_implementation",
          status: "completed",
          passed: false,
          qualityScore: 0.5,
          latencyMs: 1600,
          totalTokens: 450,
          assertionOutcomes: [],
        },
        {
          targetKey: "ollama-local::qwen2.5-coder:32b",
          accountId: "ollama-local",
          provider: "local",
          modelId: "qwen2.5-coder:32b",
          caseId: "cc-safe-lookup-bugfix",
          taskClass: "bug_triage_debugging",
          status: "timed_out",
          passed: false,
          qualityScore: 0,
          latencyMs: 30_000,
          error: `Timeout reading ${FAKE_HOME}/socket`,
          assertionOutcomes: [],
        },
      ];

      const report = aggregateBenchmarkResults(plan, caseResults, NOW_MS, FAKE_HOME);

      expect(report.winner?.modelId).toBe("gpt-5.4");
      expect(report.scoreboard.map((s) => s.modelId)).toEqual([
        "gpt-5.4",
        "claude-sonnet-4-6",
        "qwen2.5-coder:32b",
      ]);
      expect(report.scoreboard[0]?.rank).toBe(1);
      expect(report.scoreboard[0]?.winner).toBe(true);
      expect(report.scoreboard[0]?.p50LatencyMs).toBe(600);
      expect(report.scoreboard[0]?.p95LatencyMs).toBe(690);
      expect(report.scoreboard[1]?.winner).toBe(false);
      expect(report.scoreboard[2]?.timedOutCases).toBe(1);
      expect(report.scoreboard[2]?.avgQualityScore).toBe(0.5);
      expect(report.scoreboard[2]?.passRate).toBe(0.3333);

      // Calibration observations grouped cleanly by (modelId, taskClass)
      expect(report.calibrationObservations).toHaveLength(6);
      const qwenBackendObs = report.calibrationObservations.find(
        (o) => o.modelId === "qwen2.5-coder:32b" && o.taskClass === "backend_implementation",
      );
      expect(qwenBackendObs).toEqual({
        modelId: "qwen2.5-coder:32b",
        taskClass: "backend_implementation",
        trials: 2,
        successes: 1.5,
        updatedAt: new Date(NOW_MS).toISOString(),
        avgLatencyMs: 1400,
        avgTokensPerTask: 450,
      });

      const qwenTriageObs = report.calibrationObservations.find(
        (o) => o.modelId === "qwen2.5-coder:32b" && o.taskClass === "bug_triage_debugging",
      );
      expect(qwenTriageObs?.trials).toBe(1);
      expect(qwenTriageObs?.successes).toBe(0);
      expect(qwenTriageObs?.avgLatencyMs).toBeUndefined(); // timed_out excluded from completed avgLatencyMs

      // Error message scrubbed of FAKE_HOME
      const timedOutRes = report.caseResults.find((r) => r.status === "timed_out");
      expect(timedOutRes?.error).not.toContain(FAKE_HOME);
      expect(timedOutRes?.error).toContain("<redacted-path>");
    });

    it("never emits calibration observations on dryRun and sets winner=null when all targets fail", () => {
      const dryPlan = planBenchmarkRun({
        accounts: makeMixedPool(),
        request: {
          suiteId: "fast_triage_latency",
          targets: ["codex-primary:gpt-5.4"],
          dryRun: true,
          recordCalibration: true,
        },
        nowMs: NOW_MS,
      });

      const failedResult: BenchmarkCaseResult = {
        targetKey: "codex-primary::gpt-5.4",
        accountId: "codex-primary",
        provider: "openai",
        modelId: "gpt-5.4",
        caseId: "ft-http-429-triage",
        status: "failed",
        passed: false,
        qualityScore: 0,
        latencyMs: 500,
        error: "HTTP 500",
        assertionOutcomes: [],
      };

      expect(buildCalibrationObservations(dryPlan, [failedResult], NOW_MS)).toEqual([]);

      const dryReport = aggregateBenchmarkResults(dryPlan, [failedResult], NOW_MS);
      expect(dryReport.calibrationObservations).toEqual([]);
      expect(dryReport.winner).toBeNull();
      expect(dryReport.scoreboard[0]?.winner).toBe(false);
    });

    it("breaks ties by estimatedUsd then modelId/accountId, merges same-model multi-account calibration, and formats winner report cleanly", () => {
      const twoAccountPool = [
        makeAccount({
          id: "openai-b",
          provider: "openai",
          billingKind: "api_payg",
          models: ["gpt-5.4"],
          quota: { capturedAt: new Date(NOW_MS).toISOString(), source: "mock", windows: [] },
        }),
        makeAccount({
          id: "openai-a",
          provider: "openai",
          billingKind: "subscription",
          models: ["gpt-5.4"],
        }),
      ];

      const plan = planBenchmarkRun({
        accounts: twoAccountPool,
        request: {
          suiteId: "fast_triage_latency",
          targets: ["openai-b:gpt-5.4", "openai-a:gpt-5.4"],
          dryRun: false,
          recordCalibration: true,
        },
        nowMs: NOW_MS,
      });

      const results: BenchmarkCaseResult[] = [
        // Equal quality=1, passRate=1, p50=400, but openai-b costs $0.02 vs openai-a $0 -> openai-a wins!
        {
          targetKey: "openai-b::gpt-5.4",
          accountId: "dirty/account/path", // matched via planTarget.targetKey -> normalized to openai-b!
          provider: "openai",
          modelId: "gpt-5.4",
          caseId: "ft-http-429-triage",
          status: "completed",
          passed: true,
          qualityScore: 1,
          latencyMs: 400,
          totalTokens: 200,
          estimatedUsd: 0.02,
          assertionOutcomes: [],
        },
        {
          targetKey: "openai-a::gpt-5.4",
          accountId: "openai-a",
          provider: "openai",
          modelId: "gpt-5.4",
          caseId: "ft-http-429-triage",
          status: "completed",
          passed: true,
          qualityScore: 1,
          latencyMs: 400,
          totalTokens: 300,
          estimatedUsd: 0,
          assertionOutcomes: [],
        },
      ];

      const report = aggregateBenchmarkResults(plan, results, NOW_MS, FAKE_HOME);
      expect(report.winner?.accountId).toBe("openai-a");
      expect(report.scoreboard.map((s) => s.accountId)).toEqual(["openai-a", "openai-b"]);
      // Plan-target alignment normalized dirty accountId to openai-b.
      expect(report.caseResults[0]?.accountId).toBe("openai-b");
      // Same model across 2 accounts merged into 1 calibration observation with 2 trials!
      expect(report.calibrationObservations).toHaveLength(1);
      expect(report.calibrationObservations[0]).toEqual({
        modelId: "gpt-5.4",
        taskClass: "bug_triage_debugging",
        trials: 2,
        successes: 2,
        updatedAt: new Date(NOW_MS).toISOString(),
        avgLatencyMs: 400,
        avgTokensPerTask: 250,
      });

      const winnerText = formatBenchmarkRunText(report, FAKE_HOME);
      expect(winnerText).toContain("Winner: gpt-5.4 (openai-a, openai)");
      expect(winnerText).toContain("#1*");
      expect(winnerText).toContain("400/400ms");
      expect(formatBenchmarkListText([], FAKE_HOME)).toContain("No benchmark suites available.");
    });
  });

  describe("zero-prompt / zero-response / zero-PII projections & CLI formatters", () => {
    it("strips extra prompt/response fields, dirty adapterKind, ANSI/C1 escapes, host paths, URLs, emails, secrets, and usernames", () => {
      const synthOpenAi = joinChunks(["sk-", "proj-abcd", "ef123456", "7890wxyz"]);
      const synthGh = joinChunks(["ghp_", "11223344", "55667788", "aabbccdd"]);
      const synthHr = joinChunks(["hrgw_", "alpha123", "beta4567", "gamma890"]);
      const synthJwt = joinChunks(["eyJhbGci", "OiJIUzI1", "NiJ9.abc", "def12345", ".sig67890"]);
      const synthUuid = joinChunks(["123e4567", "e89b", "12d3", "a456", "426614174000"], "-");
      const synthPem = `${joinChunks(["-----BEGIN ", "RSA PRIVATE ", "KEY-----"])}\nMIIEpAIBAAKCAQ\n${joinChunks(["-----END ", "RSA PRIVATE ", "KEY-----"])}`;

      const dirtyPlan = {
        schemaVersion: 1,
        plannedAt: new Date(NOW_MS).toISOString(),
        suite: {
          ...summarizeBenchmarkSuite(BUILTIN_BENCHMARK_SUITES[0], FAKE_HOME),
          name: `\x1b[31mSuite ${FAKE_HOME}/work ${synthOpenAi}\x1b[0m`,
          description: "\x9b31mDesc https://admin:pw@api.example.com/v1?k=1 alex@example.com",
          prompt: "SECRET_PROMPT_MUST_NOT_LEAK",
          cases: [
            {
              id: "cc-rate-limiter",
              title: `Case ${synthGh} C:\\Users\\alexsample\\code`,
              taskClass: "backend_implementation" as TaskClass,
              maxTokens: 512,
              promptChars: 200,
              assertionCount: 999,
              assertionTypes: ["contains"],
              prompt: "CASE_PROMPT_MUST_NOT_LEAK",
              systemPrompt: "SYSTEM_PROMPT_MUST_NOT_LEAK",
            },
          ],
        },
        trustTier: "private",
        requireZeroDataRetention: false,
        weight: "medium",
        trafficClass: "arena",
        dryRun: true,
        recordCalibration: false,
        targets: [
          {
            targetKey: "claude-primary::claude-sonnet-4-6",
            requestedSpec: "anthropic:claude-sonnet-4-6",
            accountId: "claude-primary",
            accountLabel: `Alex ${synthHr} ${FAKE_HOME}/cfg`,
            provider: "anthropic",
            adapterKind: `${FAKE_HOME}/evil-adapter ${synthOpenAi}` as AdapterKind,
            family: "anthropic",
            modelId: "claude-sonnet-4-6",
            billingKind: "subscription",
            zeroDataRetention: true,
            priorEvalScore: 0.92,
            paygBlendedCostPer1M: 6,
            estimatedTokens: 1500,
            estimatedUsd: 0,
            estimatedAvoidedPaygUsd: 0.009,
            rawPrompt: "TARGET_PROMPT_MUST_NOT_LEAK",
          },
        ],
        disqualified: [
          {
            requestedSpec: "bad-target",
            reasonCode: "model_not_found",
            detail: `Failed for usr_998877 ${synthUuid} ${synthJwt} ${synthPem}`,
          },
        ],
        totalInvocations: 1,
        estimatedPromptTokens: 200,
        estimatedCompletionTokens: 512,
        estimatedTotalTokens: 712,
        estimatedUsd: 0,
        estimatedAvoidedPaygUsd: 0.009,
        guardrailBlocked: false,
        guardrailSummary: `Check file://${FAKE_HOME}/guardrails.json`,
        advisories: ["User alexsample on /private/tmp/bench-run"],
        secretPayload: "TOP_LEVEL_SECRET_MUST_NOT_LEAK",
      } as unknown as BenchmarkPlan;

      const safePlan = projectSafeBenchmarkPlan(dirtyPlan, FAKE_HOME);
      const safePlanJson = JSON.stringify(safePlan);

      // Invalid adapterKind stripped!
      expect(safePlan.targets[0]?.adapterKind).toBeUndefined();
      // Capped assertionCount!
      expect(safePlan.suite.cases[0]?.assertionCount).toBe(MAX_BENCHMARK_ASSERTIONS_PER_CASE);

      const forbiddenTokens = [
        "SECRET_PROMPT_MUST_NOT_LEAK",
        "CASE_PROMPT_MUST_NOT_LEAK",
        "SYSTEM_PROMPT_MUST_NOT_LEAK",
        "TARGET_PROMPT_MUST_NOT_LEAK",
        "TOP_LEVEL_SECRET_MUST_NOT_LEAK",
        synthOpenAi,
        synthGh,
        synthHr,
        synthJwt,
        synthUuid,
        "MIIEpAIBAAKCAQ",
        "alex@example.com",
        "alexsample",
        "admin:pw@",
        "usr_998877",
        "/private/tmp/bench-run",
        "\x1b",
        "\x9b",
      ];
      for (const tok of forbiddenTokens) {
        expect(safePlanJson).not.toContain(tok);
      }

      const dirtyReport = {
        schemaVersion: 1,
        generatedAt: new Date(NOW_MS).toISOString(),
        suite: dirtyPlan.suite,
        dryRun: false,
        recordCalibration: false,
        trustTier: "private",
        requireZeroDataRetention: false,
        totalTargets: 1,
        totalCases: 1,
        totalExecutions: 1,
        overallPassRate: 0,
        overallAvgQualityScore: 0,
        totalTokens: 100,
        totalEstimatedUsd: 0,
        winner: null,
        scoreboard: [],
        caseResults: [
          {
            targetKey: "claude-primary::claude-sonnet-4-6",
            accountId: "claude-primary",
            provider: "anthropic",
            modelId: "claude-sonnet-4-6",
            caseId: "cc-rate-limiter",
            status: "failed",
            passed: true, // invalid for failed status — must coerce to false!
            qualityScore: 0.9, // must coerce to 0!
            latencyMs: 250,
            response: "RAW_MODEL_RESPONSE_MUST_NOT_LEAK",
            rawOutput: "RAW_OUTPUT_MUST_NOT_LEAK",
            error: `\x1b]0;title\x07Failed with Bearer ${synthOpenAi} at ~/secret/file`,
            assertionOutcomes: [
              {
                index: 0,
                type: "contains",
                passed: false,
                detail: `Mismatch near alex@example.com ${FAKE_HOME}/foo`,
              },
            ],
          },
        ],
        calibrationObservations: [],
        advisories: [`Advisory ${synthGh}`],
      } as unknown as BenchmarkRunReport;

      const safeReport = projectSafeBenchmarkRunReport(dirtyReport, FAKE_HOME);
      expect(safeReport.caseResults[0]?.passed).toBe(false);
      expect(safeReport.caseResults[0]?.qualityScore).toBe(0);

      const safeReportJson = JSON.stringify(safeReport);
      for (const tok of [
        "RAW_MODEL_RESPONSE_MUST_NOT_LEAK",
        "RAW_OUTPUT_MUST_NOT_LEAK",
        synthOpenAi,
        synthGh,
        "alex@example.com",
        "alexsample",
        "~/secret/file",
        "\x1b",
        "\x07",
      ]) {
        expect(safeReportJson).not.toContain(tok);
      }

      // Verify all 3 CLI text formatters emit zero ANSI/C1/prompts/responses/secrets.
      const listText = formatBenchmarkListText(listBuiltinBenchmarkSuites(FAKE_HOME), FAKE_HOME);
      const planText = formatBenchmarkPlanText(dirtyPlan, FAKE_HOME);
      const runText = formatBenchmarkRunText(dirtyReport, FAKE_HOME);

      expect(listText).toContain("coding_correctness");
      expect(listText).toContain("architecture_synthesis");
      expect(listText).toContain("fast_triage_latency");
      expect(planText).toContain("Headrace Benchmark Plan:");
      expect(runText).toContain("Headrace Benchmark Report:");

      for (const text of [listText, planText, runText]) {
        expect(
          [...text].some((ch) => {
            const c = ch.charCodeAt(0);
            return c === 0x1b || c === 0x9b || c === 0x9d || c === 0x07;
          }),
        ).toBe(false);
        expect(text).not.toContain("allowRequest");
        expect(text).not.toContain("RAW_MODEL_RESPONSE_MUST_NOT_LEAK");
        expect(text).not.toContain("alexsample");
        expect(text).not.toContain(synthOpenAi);
      }
    });
  });

  describe("linear O(N) scrubber & ReDoS resistance (<100ms)", () => {
    it("scrubs 50KB-100KB adversarial backtracking payloads in strictly linear time (<100ms each)", () => {
      const payloads: Array<{ name: string; input: string }> = [
        {
          name: "email-like repeated labels",
          input: `user@${"a1.".repeat(25_000)}!`,
        },
        {
          name: "long alpha run without @",
          input: `${"a".repeat(80_000)} end`,
        },
        {
          name: "url with massive trailing punctuation",
          input: `https://example.com/${"p".repeat(30_000)}${".".repeat(30_000)}`,
        },
        {
          name: "unterminated ANSI OSC and C1 escape flood",
          input: `\x1b[31;1m${"x".repeat(40_000)}\x9d${"y".repeat(40_000)}`,
        },
        {
          name: "unterminated PEM with decoy END footers",
          input: `${joinChunks(["-----BEGIN ", "RSA PRIVATE ", "KEY-----"])}${"-----END FAKE-----".repeat(2_000)}${"A".repeat(40_000)}`,
        },
        {
          name: "repeated db url credential prefixes",
          input: `${"postgres://a:".repeat(6_000)}tail`,
        },
        {
          name: "massive hex and whitespace flood",
          input: `${"abcdef0123456789".repeat(4_000)} ${" ".repeat(20_000)}ok`,
        },
      ];

      for (const { name, input } of payloads) {
        const start = performance.now();
        const result = scrubBenchmarkText(input, FAKE_HOME);
        const elapsedMs = performance.now() - start;
        expect(typeof result).toBe("string");
        expect(
          elapsedMs,
          `ReDoS check failed for '${name}' (${elapsedMs.toFixed(1)}ms)`,
        ).toBeLessThan(100);
      }

      // Also verify unclosed 80KB JSON fence grades in linear time (<100ms).
      const unclosedFence = `\`\`\`json\n${"a".repeat(80_000)}`;
      const fenceCase: BenchmarkCaseSpec = {
        id: "fence-redos",
        title: "Fence Linear Check",
        prompt: "p",
        assertions: [{ type: "json_object", requiredKeys: ["a"] }],
      };
      const startFence = performance.now();
      const grade = gradeBenchmarkCaseResponse(fenceCase, unclosedFence, 10);
      const fenceElapsedMs = performance.now() - startFence;
      expect(grade.passed).toBe(false);
      expect(fenceElapsedMs).toBeLessThan(100);
    });

    it("resolves distinct redacted-ID accounts without duplicate_target collisions and returns exact internal bindings", () => {
      const uuidAccId = joinChunks(["550e8400", "e29b", "41d4", "a716", "446655440000"], "-");
      const hexAccId = joinChunks(["deadbeef", "cafebabe", "01234567", "89abcdef"]);
      const redactedPool: AccountRecord[] = [
        makeAccount({
          id: "acct_openai_1",
          label: "OpenAI Seat 1",
          provider: "openai",
          models: ["gpt-5.3-codex"],
        }),
        makeAccount({
          id: "acct_openai_2",
          label: "OpenAI Seat 2",
          provider: "openai",
          models: ["gpt-5.3-codex"],
        }),
        makeAccount({
          id: "alexsample-claude",
          label: "Claude Personal",
          provider: "anthropic",
          models: ["claude-sonnet-4-6"],
        }),
        makeAccount({
          id: uuidAccId,
          label: "Google UUID",
          provider: "google",
          models: ["gemini-2.5-pro"],
        }),
        makeAccount({
          id: hexAccId,
          label: "Local Hex",
          provider: "local",
          billingKind: "local_free",
          adapterKind: "ollama",
          models: ["qwen2.5-coder:32b"],
          quota: { capturedAt: new Date(NOW_MS).toISOString(), source: "mock", windows: [] },
        }),
      ];

      const { plan, targetBindings } = planBenchmarkRunWithBindings({
        accounts: redactedPool,
        request: {
          suiteId: "fast_triage_latency",
          maxTargets: 5,
        },
        nowMs: NOW_MS,
        homeDir: FAKE_HOME,
      });

      expect(plan.targets).toHaveLength(5);
      expect(plan.disqualified).toHaveLength(0);
      expect(new Set(plan.targets.map((t) => t.accountId)).size).toBe(5);
      expect(new Set(plan.targets.map((t) => t.targetKey)).size).toBe(5);

      // Internal bindings preserve exact raw account IDs for gateway execution.
      expect(targetBindings).toHaveLength(5);
      expect(new Set(targetBindings.map((b) => b.rawAccountId))).toEqual(
        new Set(["acct_openai_1", "acct_openai_2", "alexsample-claude", uuidAccId, hexAccId]),
      );

      // Zero raw account IDs or OS usernames leak anywhere in external plan JSON.
      const planJson = JSON.stringify(plan);
      for (const secret of ["acct_openai_1", "acct_openai_2", "alexsample", uuidAccId, hexAccId]) {
        expect(planJson).not.toContain(secret);
      }

      // Genuine duplicate explicit request against the same raw account still deduplicates cleanly.
      const dupPlan = planBenchmarkRun({
        accounts: [redactedPool[0]],
        request: {
          suiteId: "fast_triage_latency",
          targets: ["openai:gpt-5.3-codex", "openai:gpt-5.3-codex"],
        },
        nowMs: NOW_MS,
        homeDir: FAKE_HOME,
      });
      expect(dupPlan.targets).toHaveLength(1);
      expect(dupPlan.disqualified).toHaveLength(1);
      expect(dupPlan.disqualified[0]?.reasonCode).toBe("duplicate_target");
    });

    it("scrubs IPv6 bracketed webhook and credentialed URLs cleanly in O(N) time without truncating at ']'", () => {
      const ipv6Webhook =
        "http://[::1]:7842/api/webhooks/slack-secret-123456?token=my_super_secret_val";
      const ipv6Cred = "http://user:pass@[::1]:7842/secret?token=abc123456";
      const wrappedIpv6 = "[http://[::1]:7842/admin?token=wrapped_secret_99]";
      const bareIpv6 = "http://[::1]";

      const sWebhook = scrubBenchmarkText(ipv6Webhook, FAKE_HOME);
      expect(sWebhook).toBe("http://[::1]:7842/[redacted-url]");
      expect(sWebhook).not.toContain("slack-secret-123456");
      expect(sWebhook).not.toContain("my_super_secret_val");

      const sCred = scrubBenchmarkText(ipv6Cred, FAKE_HOME);
      expect(sCred).toBe("http://[::1]:7842/[redacted-url]");
      expect(sCred).not.toContain("user:pass");
      expect(sCred).not.toContain("abc123456");

      const sWrapped = scrubBenchmarkText(wrappedIpv6, FAKE_HOME);
      expect(sWrapped).toBe("[http://[::1]:7842/[redacted-url]]");
      expect(sWrapped).not.toContain("wrapped_secret_99");

      expect(scrubBenchmarkText(bareIpv6, FAKE_HOME)).toBe("http://[::1]");

      const t0 = performance.now();
      const flooded = scrubBenchmarkText(`http://[::1]${"]".repeat(30_000)}`, FAKE_HOME);
      expect(performance.now() - t0).toBeLessThan(100);
      expect(flooded.startsWith("http://[::1]")).toBe(true);
    });

    it("scrubs non-HTTP credentialed URIs, comma/semicolon URLs, and Authorization Basic/Digest/Token headers in O(N) time", () => {
      // 1. Non-HTTP credentialed URIs (redacted before EMAIL_REGEX).
      expect(
        scrubBenchmarkText("postgres://admin:SuperSecretPass@127.0.0.1:5432/prod", FAKE_HOME),
      ).toBe("postgres://[REDACTED]@127.0.0.1:5432/prod");
      expect(
        scrubBenchmarkText("postgresql://dbuser:DbSecret@db.internal:5432/app", FAKE_HOME),
      ).toBe("postgresql://[REDACTED]@db.internal:5432/app");
      expect(scrubBenchmarkText("redis://:RedisPass99@127.0.0.1:6379/0", FAKE_HOME)).toBe(
        "redis://[REDACTED]@127.0.0.1:6379/0",
      );
      expect(scrubBenchmarkText("rediss://onlyTok99@cache.internal:6380/0", FAKE_HOME)).toBe(
        "rediss://[REDACTED]@cache.internal:6380/0",
      );
      expect(
        scrubBenchmarkText("mongodb+srv://dbuser:DbSecret@cluster.internal/app", FAKE_HOME),
      ).toBe("mongodb+srv://[REDACTED]@cluster.internal/app");
      expect(scrubBenchmarkText("mysql://root:RootPw123@127.0.0.1:3306/main", FAKE_HOME)).toBe(
        "mysql://[REDACTED]@127.0.0.1:3306/main",
      );
      expect(scrubBenchmarkText("amqps://guest:AmqpPw@broker.internal:5671/vhost", FAKE_HOME)).toBe(
        "amqps://[REDACTED]@broker.internal:5671/vhost",
      );
      expect(scrubBenchmarkText("wss://streamTok@stream.internal/events", FAKE_HOME)).toBe(
        "wss://[REDACTED]@stream.internal/events",
      );
      expect(scrubBenchmarkText("ws://sockTok123@127.0.0.1:8080/live", FAKE_HOME)).toBe(
        "ws://[REDACTED]@127.0.0.1:8080/live",
      );

      // 2. Comma/semicolon inside URLs must NOT truncate before secret query/path; trailing ','/';' preserved.
      const commaUrl = scrubBenchmarkText(
        "Called https://api.example.com/v1/items/a,b;c?token=secretVal99, then https://api.example.com/p;jsessionid=xyz?api_key=k88;",
        FAKE_HOME,
      );
      expect(commaUrl).toBe(
        "Called https://api.example.com/[redacted-url], then https://api.example.com/[redacted-url];",
      );
      expect(commaUrl).not.toContain("secretVal99");
      expect(commaUrl).not.toContain("jsessionid");
      expect(commaUrl).not.toContain("k88");

      // 3. Authorization / Proxy-Authorization Basic, Digest, Token credentials.
      const basicCred = joinChunks(["dXNl", "cjpw", "YXNz", "MTIz"]);
      expect(scrubBenchmarkText(`Authorization: Basic ${basicCred}`, FAKE_HOME)).toBe(
        "Authorization: Basic [REDACTED]",
      );
      expect(scrubBenchmarkText(`Proxy-Authorization: Basic ${basicCred}`, FAKE_HOME)).toBe(
        "Proxy-Authorization: Basic [REDACTED]",
      );
      expect(scrubBenchmarkText("authorization: Digest digestSecret99", FAKE_HOME)).toBe(
        "authorization: Digest [REDACTED]",
      );
      expect(scrubBenchmarkText("Authorization: Token myTokenVal99", FAKE_HOME)).toBe(
        "Authorization: Token [REDACTED]",
      );

      // 4. Linear O(N) performance on adversarial inputs.
      const tStart = performance.now();
      scrubBenchmarkText(
        `Proxy-Authorization: Basic ${" ".repeat(20_000)} ${"wss://tok".repeat(3_000)} https://example.com/${";".repeat(15_000)}?token=abc`,
        FAKE_HOME,
      );
      expect(performance.now() - tStart).toBeLessThan(100);
    });
  });
});
