import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { type AccountRecord, createDemoPool } from "@headrace/core";
import { afterEach, describe, expect, it } from "vitest";
import {
  ClaudeCliAdapter,
  CodexCliAdapter,
  GeminiCliAdapter,
  parseGeminiJsonOutput,
} from "../src/index.js";

const NOW = Date.parse("2026-12-07T00:30:00.000Z");

function writeExecutable(filePath: string, script: string): void {
  fs.writeFileSync(filePath, `#!/usr/bin/env node\n${script}\n`, { mode: 0o755 });
}

describe("Isolated-vault Codex, Claude, and Gemini CLI adapters", () => {
  let tmpDir = "";

  afterEach(() => {
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      tmpDir = "";
    }
    Reflect.deleteProperty(process.env, "OPENAI_API_KEY");
    Reflect.deleteProperty(process.env, "ANTHROPIC_API_KEY");
  });

  it("runs CodexCliAdapter in an isolated 0700 CODEX_HOME, scrubs host keys, and probes quota via JSON-RPC", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-codex-cli-"));
    const homeDir = path.join(tmpDir, "home");
    const fakeBin = path.join(tmpDir, "fake-codex.mjs");
    process.env.OPENAI_API_KEY = "sk-host-secret-must-not-leak";

    writeExecutable(
      fakeBin,
      `
      const args = process.argv.slice(2);
      if (args[0] === "app-server") {
        let buf = "";
        process.stdin.on("data", (chunk) => {
          buf += chunk.toString("utf8");
          const lines = buf.split("\\n");
          buf = lines.pop() || "";
          for (const line of lines) {
            if (!line.trim()) continue;
            const msg = JSON.parse(line);
            if (msg.method === "initialize") {
              console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { ok: true } }));
            } else if (msg.method === "account/rateLimits/read") {
              console.log(JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  rateLimits: {
                    primary: { usedPercent: 15, windowDurationMins: 300, resetsAt: Math.floor((Date.now() + 3600000) / 1000) },
                    secondary: { usedPercent: 5, windowDurationMins: 10080, resetsAt: Math.floor((Date.now() + 2 * 86400000) / 1000) }
                  }
                }
              }));
              process.exit(0);
            }
          }
        });
      } else {
        if (process.env.OPENAI_API_KEY) {
          console.error("SECRET LEAKED");
          process.exit(1);
        }
        console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "codex_home=" + process.env.CODEX_HOME + " xdg=" + process.env.XDG_CONFIG_HOME } }));
        console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 20, output_tokens: 10 } }));
      }
      `,
    );

    const base = createDemoPool(NOW)[0];
    if (!base) throw new Error("missing demo account");
    const account: AccountRecord = {
      ...base,
      adapterKind: "codex_cli",
      vaultDir: "codex-isolated",
    };

    const adapter = new CodexCliAdapter({ binary: fakeBin, headraceHome: homeDir });
    expect(adapter.supports(account)).toBe(true);

    const res = await adapter.complete(account, {
      model: "gpt-5.3-codex",
      messages: [{ role: "user", content: "hi" }],
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.response.content).toContain(
        path.join("vault", "accounts", "codex-isolated", "codex"),
      );
      expect(res.response.content).toContain(
        path.join("vault", "accounts", "codex-isolated", "codex", ".config"),
      );
      expect(res.response.usage.totalTokens).toBe(30);
    }

    const probe = await adapter.probeQuota(account);
    expect(probe.ok).toBe(true);
    if (probe.ok) {
      expect(probe.quota.windows).toHaveLength(2);
      expect(probe.quota.windows[0]?.remainingFraction).toBe(0.85);
      expect(probe.quota.windows[1]?.remainingFraction).toBe(0.95);
    }
  });

  it("runs ClaudeCliAdapter and GeminiCliAdapter with scrubbed envs and rejects vaultDir traversal", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-claude-cli-"));
    const homeDir = path.join(tmpDir, "home");
    const fakeClaude = path.join(tmpDir, "fake-claude.mjs");
    const fakeGemini = path.join(tmpDir, "fake-gemini.mjs");
    process.env.ANTHROPIC_API_KEY = "sk-ant-host-secret";

    writeExecutable(
      fakeClaude,
      `
      const args = process.argv.slice(2);
      if (args[0] === "auth") {
        console.log(JSON.stringify({ loggedIn: true, five_hour: { utilization: 0.2 }, seven_day: { utilization: 0.4 } }));
      } else {
        if (process.env.ANTHROPIC_API_KEY) { process.exit(2); }
        console.log(JSON.stringify({ is_error: false, result: "claude_dir=" + process.env.CLAUDE_CONFIG_DIR, usage: { input_tokens: 11, output_tokens: 7 } }));
      }
      `,
    );

    writeExecutable(
      fakeGemini,
      `console.log(JSON.stringify({ response: "gemini_home=" + process.env.GEMINI_CLI_HOME }));`,
    );

    const baseClaude = createDemoPool(NOW)[1];
    const baseGemini = createDemoPool(NOW)[2];
    if (!baseClaude || !baseGemini) throw new Error("missing demo accounts");

    const claudeAcc: AccountRecord = {
      ...baseClaude,
      adapterKind: "claude_cli",
      vaultDir: "claude-1",
    };
    const claudeAdapter = new ClaudeCliAdapter({ binary: fakeClaude, headraceHome: homeDir });
    const cRes = await claudeAdapter.complete(claudeAcc, {
      model: "claude-sonnet-4-6",
      messages: [{ role: "user", content: "hello" }],
    });
    expect(cRes.ok).toBe(true);
    if (cRes.ok) {
      expect(cRes.response.content).toContain(path.join("vault", "accounts", "claude-1", "claude"));
    }

    const cProbe = await claudeAdapter.probeQuota(claudeAcc);
    expect(cProbe.ok).toBe(true);
    if (cProbe.ok) {
      expect(cProbe.quota.windows[0]?.remainingFraction).toBe(0.8);
    }

    // Reject path traversal in vaultDir
    const badAcc: AccountRecord = { ...claudeAcc, vaultDir: "../../etc" };
    const badRes = await claudeAdapter.complete(badAcc, {
      model: "claude-sonnet-4-6",
      messages: [{ role: "user", content: "hello" }],
    });
    expect(badRes.ok).toBe(false);
    if (!badRes.ok) {
      expect(badRes.error.httpStatus).toBe(401);
      expect(badRes.error.localCode).toBe("account_misconfigured");
    }

    const geminiAcc: AccountRecord = {
      ...baseGemini,
      adapterKind: "gemini_cli",
      vaultDir: "gemini-1",
    };
    const geminiAdapter = new GeminiCliAdapter({ binary: fakeGemini, headraceHome: homeDir });
    const gRes = await geminiAdapter.complete(geminiAcc, {
      model: "gemini-2.5-pro",
      messages: [{ role: "user", content: "inspect" }],
    });
    expect(gRes.ok).toBe(true);
    if (gRes.ok) {
      expect(gRes.response.content).toContain(path.join("vault", "accounts", "gemini-1", "gemini"));
    }

    // Reject CLI flag injection via model ID
    const injected = await claudeAdapter.complete(claudeAcc, {
      model: "--dangerously-skip-permissions",
      messages: [{ role: "user", content: "hi" }],
    });
    expect(injected.ok).toBe(false);
    if (!injected.ok) {
      expect(injected.error.httpStatus).toBe(400);
    }

    // Early-exiting CLI with large stdin (>128 KiB) must not crash with unhandled EPIPE
    const exitEarly = path.join(tmpDir, "exit-early.mjs");
    writeExecutable(exitEarly, "process.exit(1);");
    const epipeAdapter = new ClaudeCliAdapter({ binary: exitEarly, headraceHome: homeDir });
    const bigRes = await epipeAdapter.complete(claudeAcc, {
      model: "claude-sonnet-4-6",
      messages: [{ role: "user", content: "x".repeat(160_000) }],
    });
    expect(bigRes.ok).toBe(false);

    // Real `claude auth status --json` exits with code 1 while emitting {"loggedIn": false} on stdout.
    const signedOutClaude = path.join(tmpDir, "signed-out-claude.mjs");
    writeExecutable(
      signedOutClaude,
      'console.log(JSON.stringify({ loggedIn: false, authMethod: "none" })); process.exit(1);',
    );
    const signedOutAdapter = new ClaudeCliAdapter({
      binary: signedOutClaude,
      headraceHome: homeDir,
    });
    const signedOutProbe = await signedOutAdapter.probeQuota(claudeAcc);
    expect(signedOutProbe.ok).toBe(false);
    if (!signedOutProbe.ok) {
      expect(signedOutProbe.error).toMatch(/signed out/i);
    }

    // Exit 0 with empty or non-object JSON must fail closed (never mark account healthy or throw TypeError).
    for (const badStdout of ["", "null", "[]", "false", '"err"', "not-json"]) {
      const badProbeBin = path.join(
        tmpDir,
        `bad-claude-${Math.random().toString(36).slice(2, 8)}.mjs`,
      );
      writeExecutable(badProbeBin, `process.stdout.write(${JSON.stringify(badStdout)});`);
      const badProbeAdapter = new ClaudeCliAdapter({ binary: badProbeBin, headraceHome: homeDir });
      const res = await badProbeAdapter.probeQuota(claudeAcc);
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.error).toMatch(/empty or non-object JSON/i);
      }
    }

    // Gemini CLI 0.46+ structured JSON errors on stderr/stdout (even with leading braced log lines,
    // multi-JSON streams, or exit 0), without false-matching inline JSON inside plain-text prose
    const parsedErr = parseGeminiJsonOutput(
      'Loaded config {mode: headless}\n{\n  "session_id": "abc",\n  "error": {\n    "type": "Error",\n    "message": "Please set an Auth method in your settings.json"\n  }\n}',
      "gemini-2.5-pro",
    );
    expect(parsedErr.errorText).toBe("Please set an Auth method in your settings.json");
    const parsedMulti = parseGeminiJsonOutput(
      '{"debug": true}\n{"session_id": "abc", "error": {"type": "Error", "message": "Authentication required"}}',
      "gemini-2.5-pro",
    );
    expect(parsedMulti.errorText).toBe("Authentication required");
    expect(parseGeminiJsonOutput("Hello {world}!", "gemini-2.5-pro")).toEqual({});
    expect(
      parseGeminiJsonOutput(
        'Example error: {"error": {"message": "Not logged in"}}',
        "gemini-2.5-pro",
      ),
    ).toEqual({});
    expect(parseGeminiJsonOutput('Sample: {"response": "ok"} end', "gemini-2.5-pro")).toEqual({});
    const deepPrettyErr = parseGeminiJsonOutput(
      `[warn] {init}\n${JSON.stringify(
        {
          session_id: "deep-1",
          error: {
            type: "Error",
            message: "Please set an Auth method",
            details: Array.from({ length: 12 }, (_, idx) => ({ item: idx, nested: { ok: false } })),
          },
        },
        null,
        2,
      )}\n{"telemetry":"done"}`,
      "gemini-2.5-pro",
    );
    expect(deepPrettyErr.errorText).toBe("Please set an Auth method");

    // Multi-JSON stream with >= 6 trailing telemetry objects must still find earlier Gemini payload in O(k)
    const manyTrailingTelemetry = [
      "[warn] startup",
      JSON.stringify({
        session_id: "s-many",
        error: { type: "QuotaError", message: "Quota exceeded after 8 telemetry lines" },
      }),
      ...Array.from({ length: 8 }, (_, idx) => JSON.stringify({ telemetry: idx })),
    ].join("\n");
    expect(parseGeminiJsonOutput(manyTrailingTelemetry, "gemini-2.5-pro").errorText).toBe(
      "Quota exceeded after 8 telemetry lines",
    );

    // Trailing stats-only JSON object must NOT shadow an earlier error/response object
    const statsAfterError = `${JSON.stringify({
      error: { message: "Auth required before stats" },
    })}\n${JSON.stringify({ stats: { models: { "gemini-2.5-pro": { tokens: { prompt: 12, candidates: 0 } } } } })}`;
    expect(parseGeminiJsonOutput(statsAfterError, "gemini-2.5-pro").errorText).toBe(
      "Auth required before stats",
    );

    // Markdown fenced JSON blocks inside plain-text assistant prose must be ignored
    const fencedProse =
      'Here is an example error:\n```json\n{\n  "error": {\n    "message": "Not logged in"\n  }\n}\n```\nDone.';
    expect(parseGeminiJsonOutput(fencedProse, "gemini-2.5-pro")).toEqual({});

    // CommonMark tilde fences (`~~~`) and 4-backtick nested fences must ALSO be ignored
    const tildeFencedProse =
      'Example:\n~~~json\n{\n  "error": {\n    "message": "Not logged in"\n  }\n}\n~~~\nDone.';
    expect(parseGeminiJsonOutput(tildeFencedProse, "gemini-2.5-pro")).toEqual({});
    const nestedFenceProse = [
      "How to document the error:",
      "````markdown",
      "```json",
      "{",
      '  "error": {',
      '    "message": "Not logged in"',
      "  }",
      "}",
      "```",
      "````",
      "Done.",
    ].join("\n");
    expect(parseGeminiJsonOutput(nestedFenceProse, "gemini-2.5-pro")).toEqual({});

    // Single-line inline triple-backtick span in leading log MUST NOT latch openFence
    const inlineBacktickLog =
      '```gemini``` warning: using fallback config\n{"session_id":"s-bt","error":{"type":"AuthError","message":"Please set an Auth method"}}';
    expect(parseGeminiJsonOutput(inlineBacktickLog, "gemini-2.5-pro").errorText).toBe(
      "Please set an Auth method",
    );

    // Trailing null/empty primary or stats keys MUST NOT shadow earlier real error/response/stats
    const trailingNullErr = [
      JSON.stringify({
        session_id: "s-null-1",
        error: { type: "AuthError", message: "Please set an Auth method" },
      }),
      JSON.stringify({ event: "complete", error: null, response: null }),
    ].join("\n");
    expect(parseGeminiJsonOutput(trailingNullErr, "gemini-2.5-pro").errorText).toBe(
      "Please set an Auth method",
    );
    const trailingEmptyResp = [
      JSON.stringify({ response: "Real assistant answer" }),
      JSON.stringify({ event: "complete", response: "", error: null }),
    ].join("\n");
    expect(parseGeminiJsonOutput(trailingEmptyResp, "gemini-2.5-pro").content).toBe(
      "Real assistant answer",
    );
    const trailingNullStats = [
      JSON.stringify({
        stats: { models: { "gemini-2.5-pro": { tokens: { prompt: 21, candidates: 9 } } } },
      }),
      JSON.stringify({ event: "done", stats: null }),
    ].join("\n");
    expect(parseGeminiJsonOutput(trailingNullStats, "gemini-2.5-pro")).toEqual({
      promptTokens: 21,
      completionTokens: 9,
      structuredEnvelope: true,
    });

    // Cumulative 8 MiB fallback byte cap stops early rather than parsing >8 MiB of trailing blocks
    const validEarlyPayload = JSON.stringify({ response: "early-payload-beyond-8mib-budget" });
    const giantFakeBraces = `${validEarlyPayload}\n${Array.from({ length: 16 }, () => `{\n${"x".repeat(600_000)}\n}`).join("\n")}\n`;
    expect(parseGeminiJsonOutput(giantFakeBraces, "gemini-2.5-pro")).toEqual({});

    // Exit 0 with stats-only JSON on stdout + structured error on stderr surfaces stderr error
    const fakeGeminiStatsStderr = path.join(tmpDir, "fake-gemini-stats-stderr.mjs");
    writeExecutable(
      fakeGeminiStatsStderr,
      `console.log(JSON.stringify({ stats: { models: { "gemini-2.5-pro": { tokens: { prompt: 5, candidates: 0 } } } } })); console.error(JSON.stringify({ error: { message: "Please set an Auth method" } }));`,
    );
    const geminiStatsStderrAdapter = new GeminiCliAdapter({
      binary: fakeGeminiStatsStderr,
      headraceHome: homeDir,
      systemPoliciesDir: path.join(tmpDir, "no-sys-policies"),
    });
    const geminiStatsStderrRes = await geminiStatsStderrAdapter.complete(geminiAcc, {
      model: "gemini-2.5-pro",
      messages: [{ role: "user", content: "hi" }],
    });
    expect(geminiStatsStderrRes.ok).toBe(false);
    if (!geminiStatsStderrRes.ok) {
      expect(geminiStatsStderrRes.error.message).toBe("Please set an Auth method");
    }

    // Exit 0 with empty stats.models + stderr auth error surfaces stderr error (not raw JSON ok=true)
    const fakeGeminiEmptyModelsStderr = path.join(tmpDir, "fake-gemini-empty-models-stderr.mjs");
    writeExecutable(
      fakeGeminiEmptyModelsStderr,
      `console.log(JSON.stringify({ session_id: "s1", stats: { models: {} } })); console.error(JSON.stringify({ error: { type: "AuthError", message: "Please set an Auth method" } }));`,
    );
    const geminiEmptyModelsAdapter = new GeminiCliAdapter({
      binary: fakeGeminiEmptyModelsStderr,
      headraceHome: homeDir,
      systemPoliciesDir: path.join(tmpDir, "no-sys-policies"),
    });
    const geminiEmptyModelsRes = await geminiEmptyModelsAdapter.complete(geminiAcc, {
      model: "gemini-2.5-pro",
      messages: [{ role: "user", content: "hi" }],
    });
    expect(geminiEmptyModelsRes.ok).toBe(false);
    if (!geminiEmptyModelsRes.ok) {
      expect(geminiEmptyModelsRes.error.message).toBe("Please set an Auth method");
    }

    // Exit 0 with stats-only JSON stdout and empty stderr fails closed with empty_response (never raw JSON text)
    const fakeGeminiStatsOnly = path.join(tmpDir, "fake-gemini-stats-only.mjs");
    writeExecutable(
      fakeGeminiStatsOnly,
      `console.log(JSON.stringify({ session_id: "s2", stats: { models: { "gemini-2.5-pro": { tokens: { prompt: 5, candidates: 0 } } } } }));`,
    );
    const geminiStatsOnlyAdapter = new GeminiCliAdapter({
      binary: fakeGeminiStatsOnly,
      headraceHome: homeDir,
      systemPoliciesDir: path.join(tmpDir, "no-sys-policies"),
    });
    const geminiStatsOnlyRes = await geminiStatsOnlyAdapter.complete(geminiAcc, {
      model: "gemini-2.5-pro",
      messages: [{ role: "user", content: "hi" }],
    });
    expect(geminiStatsOnlyRes.ok).toBe(false);
    if (!geminiStatsOnlyRes.ok) {
      expect(geminiStatsOnlyRes.error.localCode).toBe("empty_response");
    }

    // CRLF line endings + malformed stats.models shapes (null, array, negative, prototype keys)
    const crlfOutput =
      '[info] {boot}\r\n{\r\n  "response": "crlf ok",\r\n  "stats": {\r\n    "models": {\r\n      "gemini-2.5-pro": { "tokens": { "prompt": 11, "candidates": 7 } }\r\n    }\r\n  }\r\n}\r\n';
    expect(parseGeminiJsonOutput(crlfOutput, "gemini-2.5-pro")).toEqual({
      content: "crlf ok",
      promptTokens: 11,
      completionTokens: 7,
      structuredEnvelope: true,
    });
    for (const badModels of [
      null,
      [],
      "invalid",
      { "gemini-2.5-pro": { tokens: { prompt: -5, candidates: Number.NaN } } },
    ]) {
      const parsedBadStats = parseGeminiJsonOutput(
        JSON.stringify({ response: "safe", stats: { models: badModels } }),
        "gemini-2.5-pro",
      );
      expect(parsedBadStats.content).toBe("safe");
      expect(parsedBadStats.promptTokens).toBeUndefined();
      expect(parsedBadStats.completionTokens).toBeUndefined();
    }
    expect(
      parseGeminiJsonOutput(
        JSON.stringify({ response: "safe", stats: { models: {} } }),
        "__proto__",
      ).promptTokens,
    ).toBeUndefined();

    const fakeGeminiErr = path.join(tmpDir, "fake-gemini-err.mjs");
    writeExecutable(
      fakeGeminiErr,
      `console.error("Loaded config {mode: headless}\\n" + JSON.stringify({ session_id: "s1", error: { type: "Error", message: "Please set an Auth method in your settings.json" } }, null, 2)); process.exit(41);`,
    );
    const geminiErrAcc: AccountRecord = {
      ...geminiAcc,
      id: "gemini-err-acc",
      vaultDir: "gemini-err-acc",
    };
    const geminiErrAdapter = new GeminiCliAdapter({
      binary: fakeGeminiErr,
      headraceHome: homeDir,
      systemPoliciesDir: path.join(tmpDir, "no-sys-policies"),
    });
    const geminiErrRes = await geminiErrAdapter.complete(geminiErrAcc, {
      model: "gemini-2.5-pro",
      messages: [{ role: "user", content: "hi" }],
    });
    expect(geminiErrRes.ok).toBe(false);
    if (!geminiErrRes.ok) {
      expect(geminiErrRes.error.message).toBe("Please set an Auth method in your settings.json");
    }

    // Gemini exit 0 with structured JSON error and no response text must fail cleanly
    const fakeGeminiExit0Err = path.join(tmpDir, "fake-gemini-exit0-err.mjs");
    writeExecutable(
      fakeGeminiExit0Err,
      `console.log(JSON.stringify({ session_id: "s2", error: { type: "QuotaError", message: "Quota exceeded" } }));`,
    );
    const geminiExit0Adapter = new GeminiCliAdapter({
      binary: fakeGeminiExit0Err,
      headraceHome: homeDir,
      systemPoliciesDir: path.join(tmpDir, "no-sys-policies"),
    });
    const geminiExit0Res = await geminiExit0Adapter.complete(geminiErrAcc, {
      model: "gemini-2.5-pro",
      messages: [{ role: "user", content: "hi" }],
    });
    expect(geminiExit0Res.ok).toBe(false);
    if (!geminiExit0Res.ok) {
      expect(geminiExit0Res.error.message).toBe("Quota exceeded");
    }

    // Gemini exit 0 with empty stdout + structured JSON error on stderr surfaces that error (not empty_response)
    const fakeGeminiStderrErr = path.join(tmpDir, "fake-gemini-stderr-err.mjs");
    writeExecutable(
      fakeGeminiStderrErr,
      `console.error(JSON.stringify({ error: { message: "Please set an Auth method" } }));`,
    );
    const geminiStderrAdapter = new GeminiCliAdapter({
      binary: fakeGeminiStderrErr,
      headraceHome: homeDir,
      systemPoliciesDir: path.join(tmpDir, "no-sys-policies"),
    });
    const geminiStderrRes = await geminiStderrAdapter.complete(geminiErrAcc, {
      model: "gemini-2.5-pro",
      messages: [{ role: "user", content: "hi" }],
    });
    expect(geminiStderrRes.ok).toBe(false);
    if (!geminiStderrRes.ok) {
      expect(geminiStderrRes.error.localCode).toBeUndefined();
      expect(geminiStderrRes.error.message).toBe("Please set an Auth method");
    }

    // Gemini exit 0 with empty JSON response field + structured JSON error on stderr also surfaces stderr error
    const fakeGeminiEmptyRespStderr = path.join(tmpDir, "fake-gemini-empty-resp-stderr.mjs");
    writeExecutable(
      fakeGeminiEmptyRespStderr,
      `console.log(JSON.stringify({ response: "" })); console.error(JSON.stringify({ error: { message: "Please set an Auth method" } }));`,
    );
    const geminiEmptyRespAdapter = new GeminiCliAdapter({
      binary: fakeGeminiEmptyRespStderr,
      headraceHome: homeDir,
      systemPoliciesDir: path.join(tmpDir, "no-sys-policies"),
    });
    const geminiEmptyRespRes = await geminiEmptyRespAdapter.complete(geminiErrAcc, {
      model: "gemini-2.5-pro",
      messages: [{ role: "user", content: "hi" }],
    });
    expect(geminiEmptyRespRes.ok).toBe(false);
    if (!geminiEmptyRespRes.ok) {
      expect(geminiEmptyRespRes.error.localCode).toBeUndefined();
      expect(geminiEmptyRespRes.error.message).toBe("Please set an Auth method");
    }
  });

  it("supports host-authenticated Gemini CLI accounts (useHostHome / configDir) while preserving vault isolation and deny-all policy", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-gemini-host-"));
    const homeDir = path.join(tmpDir, "headrace-home");
    const fakeHostHome = path.join(tmpDir, "fake-host-home");
    const hostGeminiDir = path.join(fakeHostHome, ".gemini");
    const customNestedGeminiDir = path.join(fakeHostHome, "profiles", "work", ".gemini");
    const customFlatGeminiDir = path.join(fakeHostHome, ".gemini-alt");
    fs.mkdirSync(hostGeminiDir, { recursive: true });
    fs.mkdirSync(customNestedGeminiDir, { recursive: true });
    fs.mkdirSync(customFlatGeminiDir, { recursive: true });

    const prevHome = process.env.HOME;
    const prevGeminiKey = process.env.GEMINI_API_KEY;
    const prevGoogleKey = process.env.GOOGLE_API_KEY;
    process.env.HOME = fakeHostHome;
    process.env.GEMINI_API_KEY = "AIzaHostSecretMustBeScrubbed";
    process.env.GOOGLE_API_KEY = "AIzaGoogleSecretMustBeScrubbed";

    try {
      const fakeGemini = path.join(tmpDir, "fake-gemini-env.mjs");
      writeExecutable(
        fakeGemini,
        `
        const args = process.argv.slice(2);
        const policyIdx = args.indexOf("--admin-policy");
        console.log(JSON.stringify({
          response: JSON.stringify({
            home: process.env.HOME ?? null,
            geminiCliHome: process.env.GEMINI_CLI_HOME ?? null,
            xdgConfigHome: process.env.XDG_CONFIG_HOME ?? null,
            geminiApiKey: process.env.GEMINI_API_KEY ?? null,
            googleApiKey: process.env.GOOGLE_API_KEY ?? null,
            policyPath: policyIdx >= 0 ? args[policyIdx + 1] : null,
          }),
        }));
        `,
      );

      const baseGemini = createDemoPool(NOW)[2];
      if (!baseGemini) throw new Error("missing demo gemini account");
      const adapter = new GeminiCliAdapter({
        binary: fakeGemini,
        headraceHome: homeDir,
        systemPoliciesDir: path.join(tmpDir, "no-sys-policies"),
      });

      // 1. Host account (useHostHome: true, configDir: ~/.gemini) leaves GEMINI_CLI_HOME & XDG unset,
      //    preserves host HOME, scrubs API keys, and writes deny-all policy inside Headrace vault (not ~/.gemini).
      const hostAccount: AccountRecord = {
        ...baseGemini,
        id: "gemini-cli-host",
        adapterKind: "gemini_cli",
        useHostHome: true,
        configDir: hostGeminiDir,
        vaultDir: undefined,
      };
      const hostRes = await adapter.complete(hostAccount, {
        model: "gemini-2.5-pro",
        messages: [{ role: "user", content: "ping" }],
      });
      expect(hostRes.ok).toBe(true);
      if (hostRes.ok) {
        const meta = JSON.parse(hostRes.response.content) as {
          home: string | null;
          geminiCliHome: string | null;
          xdgConfigHome: string | null;
          geminiApiKey: string | null;
          googleApiKey: string | null;
          policyPath: string | null;
        };
        expect(meta.home).toBe(fakeHostHome);
        expect(meta.geminiCliHome).toBeNull();
        expect(meta.xdgConfigHome).toBeNull();
        expect(meta.geminiApiKey).toBeNull();
        expect(meta.googleApiKey).toBeNull();
        expect(meta.policyPath).toContain(
          path.join(
            "vault",
            "accounts",
            "gemini-cli-host",
            "gemini",
            "headrace-deny-all-tools.toml",
          ),
        );
        expect(fs.existsSync(path.join(hostGeminiDir, "headrace-deny-all-tools.toml"))).toBe(false);
      }

      // 2. Custom configDir ending in `.gemini` sets GEMINI_CLI_HOME to its parent so Gemini CLI joins `.gemini`.
      const nestedProfileAcc: AccountRecord = {
        ...baseGemini,
        id: "gemini-work",
        adapterKind: "gemini_cli",
        useHostHome: false,
        configDir: customNestedGeminiDir,
        vaultDir: undefined,
      };
      const nestedRes = await adapter.complete(nestedProfileAcc, {
        model: "gemini-2.5-pro",
        messages: [{ role: "user", content: "ping" }],
      });
      expect(nestedRes.ok).toBe(true);
      if (nestedRes.ok) {
        const meta = JSON.parse(nestedRes.response.content) as {
          geminiCliHome: string | null;
          xdgConfigHome: string | null;
        };
        expect(meta.geminiCliHome).toBe(path.join(fakeHostHome, "profiles", "work"));
        expect(meta.xdgConfigHome).toBeNull();
      }

      // 3. Custom configDir without `.gemini` suffix sets GEMINI_CLI_HOME directly to that dir.
      const flatProfileAcc: AccountRecord = {
        ...baseGemini,
        id: "gemini-alt",
        adapterKind: "gemini_cli",
        useHostHome: false,
        configDir: customFlatGeminiDir,
        vaultDir: undefined,
      };
      const flatRes = await adapter.complete(flatProfileAcc, {
        model: "gemini-2.5-pro",
        messages: [{ role: "user", content: "ping" }],
      });
      expect(flatRes.ok).toBe(true);
      if (flatRes.ok) {
        const meta = JSON.parse(flatRes.response.content) as { geminiCliHome: string | null };
        expect(meta.geminiCliHome).toBe(customFlatGeminiDir);
      }

      // 4. Traversal configDir and root `/.gemini` (whose parent is `/`) fail closed with account_misconfigured.
      for (const badConfigDir of ["../../etc", "/.gemini"]) {
        const badConfigAcc: AccountRecord = {
          ...hostAccount,
          configDir: badConfigDir,
        };
        const badRes = await adapter.complete(badConfigAcc, {
          model: "gemini-2.5-pro",
          messages: [{ role: "user", content: "ping" }],
        });
        expect(badRes.ok).toBe(false);
        if (!badRes.ok) {
          expect(badRes.error.httpStatus).toBe(401);
          expect(badRes.error.localCode).toBe("account_misconfigured");
        }
      }

      // 5. Vault-backed account preserves strict isolated GEMINI_CLI_HOME & XDG_CONFIG_HOME.
      const vaultAcc: AccountRecord = {
        ...baseGemini,
        id: "gemini-vault-iso",
        adapterKind: "gemini_cli",
        useHostHome: false,
        configDir: undefined,
        vaultDir: "gemini-vault-iso",
      };
      const vaultRes = await adapter.complete(vaultAcc, {
        model: "gemini-2.5-pro",
        messages: [{ role: "user", content: "ping" }],
      });
      expect(vaultRes.ok).toBe(true);
      if (vaultRes.ok) {
        const meta = JSON.parse(vaultRes.response.content) as {
          geminiCliHome: string | null;
          xdgConfigHome: string | null;
        };
        expect(meta.geminiCliHome).toContain(
          path.join("vault", "accounts", "gemini-vault-iso", "gemini"),
        );
        expect(meta.xdgConfigHome).toContain(
          path.join("vault", "accounts", "gemini-vault-iso", "gemini", ".config"),
        );
      }
    } finally {
      if (prevHome === undefined) Reflect.deleteProperty(process.env, "HOME");
      else process.env.HOME = prevHome;
      if (prevGeminiKey === undefined) Reflect.deleteProperty(process.env, "GEMINI_API_KEY");
      else process.env.GEMINI_API_KEY = prevGeminiKey;
      if (prevGoogleKey === undefined) Reflect.deleteProperty(process.env, "GOOGLE_API_KEY");
      else process.env.GOOGLE_API_KEY = prevGoogleKey;
    }
  });
});
