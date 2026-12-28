import { randomUUID } from "node:crypto";
import { type AccountRecord, type QuotaSnapshot, redactPotentialSecrets } from "@headrace/core";
import {
  assertSafeModelId,
  buildScrubbedCliEnv,
  ensureIsolatedAccountHome,
  formatMessagesAsPrompt,
  isolatedXdgEnv,
  spawnCliProcess,
  withEphemeralEmptyCwd,
} from "./cliShared.js";
import { parseCliQuotaPayload } from "./parsers.js";
import type {
  AdapterExecutionResult,
  CompletionRequest,
  ProviderAdapter,
  QuotaProbeResult,
} from "./types.js";

export interface ClaudeCliAdapterOptions {
  binary?: string;
  headraceHome?: string;
  timeoutMs?: number;
}

export function parseClaudeJsonOutput(stdout: string): {
  content: string;
  promptTokens: number;
  completionTokens: number;
  isError: boolean;
  errorText?: string;
  quota?: QuotaSnapshot;
} {
  const trimmed = stdout.trim();
  if (!trimmed) {
    return { content: "", promptTokens: 0, completionTokens: 0, isError: false };
  }

  let parsed: Record<string, unknown>;
  try {
    const obj = JSON.parse(trimmed);
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
      return { content: trimmed, promptTokens: 0, completionTokens: 0, isError: false };
    }
    parsed = obj as Record<string, unknown>;
  } catch {
    return { content: trimmed, promptTokens: 0, completionTokens: 0, isError: false };
  }

  const isError = parsed.is_error === true;
  const resultText = typeof parsed.result === "string" ? parsed.result : "";
  const usage =
    parsed.usage && typeof parsed.usage === "object"
      ? (parsed.usage as { input_tokens?: unknown; output_tokens?: unknown })
      : undefined;
  const promptTokens = typeof usage?.input_tokens === "number" ? usage.input_tokens : 0;
  const completionTokens = typeof usage?.output_tokens === "number" ? usage.output_tokens : 0;

  let quota: QuotaSnapshot | undefined;
  if (parsed.five_hour || parsed.seven_day) {
    const snap = parseCliQuotaPayload("anthropic", parsed);
    if (snap.windows.length > 0) quota = snap;
  }

  return {
    content: isError ? "" : resultText,
    promptTokens,
    completionTokens,
    isError,
    errorText: isError ? resultText || "Claude CLI reported an error." : undefined,
    quota,
  };
}

/**
 * Isolated-vault adapter for the official Anthropic Claude Code CLI (`claude`).
 * Runs each account under its own 0700 `CLAUDE_CONFIG_DIR` inside `$HEADRACE_HOME/vault`,
 * inside an ephemeral empty `0700` cwd with built-in tools and MCP servers disabled
 * for pure completion proxy calls.
 */
export class ClaudeCliAdapter implements ProviderAdapter {
  readonly name = "claude-cli";
  private readonly binary: string;
  private readonly headraceHome?: string;
  private readonly timeoutMs: number;

  constructor(options: ClaudeCliAdapterOptions = {}) {
    this.binary = options.binary ?? process.env.HEADRACE_CLAUDE_BIN ?? "claude";
    this.headraceHome = options.headraceHome;
    this.timeoutMs = options.timeoutMs ?? 120_000;
  }

  supports(account: AccountRecord): boolean {
    return account.adapterKind === "claude_cli";
  }

  async complete(
    account: AccountRecord,
    request: CompletionRequest,
    signal?: AbortSignal,
  ): Promise<AdapterExecutionResult> {
    let safeModel: string;
    try {
      safeModel = assertSafeModelId(request.model);
    } catch (err) {
      return {
        ok: false,
        error: {
          accountId: account.id,
          provider: account.provider,
          httpStatus: 400,
          message: err instanceof Error ? err.message : String(err),
        },
      };
    }

    let configDir: string;
    try {
      configDir = ensureIsolatedAccountHome(account, "claude", this.headraceHome);
    } catch (err) {
      return {
        ok: false,
        error: {
          accountId: account.id,
          provider: account.provider,
          httpStatus: 401,
          localCode: "account_misconfigured",
          message: err instanceof Error ? err.message : String(err),
        },
      };
    }

    const prompt = formatMessagesAsPrompt(request.messages);
    const args = [
      "-p",
      "--output-format",
      "json",
      "--no-session-persistence",
      "--tools",
      "",
      "--strict-mcp-config",
      "--model",
      safeModel,
    ];

    try {
      const proc = await withEphemeralEmptyCwd((emptyCwd) =>
        spawnCliProcess({
          binary: this.binary,
          args,
          cwd: emptyCwd,
          env: buildScrubbedCliEnv({
            ...isolatedXdgEnv(configDir),
            CLAUDE_CONFIG_DIR: configDir,
          }),
          stdinText: prompt,
          timeoutMs: this.timeoutMs,
          signal,
        }),
      );

      if (proc.aborted) {
        return {
          ok: false,
          error: {
            accountId: account.id,
            provider: account.provider,
            modelId: safeModel,
            aborted: true,
            message: "Claude CLI invocation aborted by caller.",
          },
        };
      }

      if (proc.timedOut) {
        return {
          ok: false,
          error: {
            accountId: account.id,
            provider: account.provider,
            httpStatus: 504,
            modelId: safeModel,
            message: `Claude CLI timed out after ${this.timeoutMs}ms.`,
          },
        };
      }

      if (proc.stdoutTruncated) {
        // Output hit the capture cap; a cut-off response must never be returned as success.
        return {
          ok: false,
          error: {
            accountId: account.id,
            provider: account.provider,
            httpStatus: 502,
            modelId: safeModel,
            message:
              "Claude CLI output was truncated (capture limit reached or still streaming after the CLI exited).",
          },
        };
      }

      if (proc.exitCode === 0 && proc.stdout.trim() === "") {
        // A clean exit with no payload is not an answer; fail so the gateway can reroute.
        return {
          ok: false,
          error: {
            accountId: account.id,
            provider: account.provider,
            httpStatus: 502,
            localCode: "empty_response",
            modelId: safeModel,
            message: "Claude CLI exited without producing a response.",
          },
        };
      }

      const parsed = parseClaudeJsonOutput(proc.stdout);
      if (proc.exitCode !== 0 || parsed.isError) {
        const errMsg =
          parsed.errorText ??
          (proc.stderr.trim() || `Claude CLI exited with code ${proc.exitCode}`);
        return {
          ok: false,
          error: {
            accountId: account.id,
            provider: account.provider,
            modelId: safeModel,
            message: redactPotentialSecrets(errMsg).slice(0, 400),
          },
        };
      }

      const content = parsed.content;
      if (content.trim() === "") {
        // No assistant text (e.g. only lifecycle events): not an answer; fail so the gateway reroutes.
        return {
          ok: false,
          error: {
            accountId: account.id,
            provider: account.provider,
            httpStatus: 502,
            localCode: "empty_response",
            modelId: safeModel,
            message: "Claude CLI produced no assistant response.",
          },
        };
      }
      const promptTokens = parsed.promptTokens || Math.ceil(prompt.length / 4);
      const completionTokens = parsed.completionTokens || Math.ceil(content.length / 4);

      return {
        ok: true,
        response: {
          id: `chatcmpl_claude_${randomUUID().slice(0, 10)}`,
          model: safeModel,
          content,
          finishReason: "stop",
          usage: {
            promptTokens,
            completionTokens,
            totalTokens: promptTokens + completionTokens,
          },
          updatedQuota: parsed.quota,
        },
      };
    } catch (err) {
      return {
        ok: false,
        error: {
          accountId: account.id,
          provider: account.provider,
          modelId: safeModel,
          message: `Failed to spawn Claude CLI '${this.binary}': ${err instanceof Error ? err.message : String(err)}`,
        },
      };
    }
  }

  /**
   * Zero-burn auth & usage probe via `claude auth status --json`.
   */
  async probeQuota(account: AccountRecord, timeoutMs = 10_000): Promise<QuotaProbeResult> {
    let configDir: string;
    try {
      configDir = ensureIsolatedAccountHome(account, "claude", this.headraceHome);
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }

    try {
      const proc = await spawnCliProcess({
        binary: this.binary,
        args: ["auth", "status", "--json"],
        cwd: configDir,
        env: buildScrubbedCliEnv({
          ...isolatedXdgEnv(configDir),
          CLAUDE_CONFIG_DIR: configDir,
        }),
        timeoutMs,
      });

      if (proc.aborted) {
        return { ok: false, error: "Claude auth status probe aborted." };
      }
      if (proc.timedOut) {
        return { ok: false, error: `Claude auth status probe timed out after ${timeoutMs}ms.` };
      }
      if (proc.stdoutTruncated) {
        return { ok: false, error: "Claude auth status probe output was truncated." };
      }

      const trimmedStdout = proc.stdout.trim();
      let parsed: Record<string, unknown> | null = null;
      if (trimmedStdout) {
        try {
          const obj = JSON.parse(trimmedStdout);
          if (obj && typeof obj === "object" && !Array.isArray(obj)) {
            parsed = obj as Record<string, unknown>;
          }
        } catch {
          // Non-JSON stdout is handled below based on exit code.
        }
      }

      // Real `claude auth status --json` exits with code 1 while emitting `{"loggedIn": false}` on stdout.
      if (parsed && parsed.loggedIn === false) {
        return { ok: false, error: "Claude account is signed out; run login for this vault." };
      }

      if (proc.exitCode !== 0) {
        const stderrMsg = redactPotentialSecrets(proc.stderr.trim()).slice(0, 400);
        return {
          ok: false,
          error: stderrMsg || `Claude auth status exited with code ${proc.exitCode}`,
        };
      }

      if (!parsed) {
        return {
          ok: false,
          error: "Claude auth status returned empty or non-object JSON.",
        };
      }

      const quota = parseCliQuotaPayload("anthropic", parsed);
      return { ok: true, quota };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }
}
