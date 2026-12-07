import { randomUUID } from "node:crypto";
import type { AccountRecord } from "@headrace/core";
import {
  assertSafeModelId,
  buildScrubbedCliEnv,
  ensureIsolatedAccountHome,
  formatMessagesAsPrompt,
  isolatedXdgEnv,
  spawnCliProcess,
  withEphemeralEmptyCwd,
} from "./cliShared.js";
import type { AdapterExecutionResult, CompletionRequest, ProviderAdapter } from "./types.js";

export interface GeminiCliAdapterOptions {
  binary?: string;
  headraceHome?: string;
  timeoutMs?: number;
}

/**
 * Isolated-vault adapter for the official Google Gemini CLI (`gemini`).
 * Runs each account with an isolated 0700 `GEMINI_CLI_HOME` inside `$HEADRACE_HOME/vault`
 * and an ephemeral empty `0700` cwd.
 */
export class GeminiCliAdapter implements ProviderAdapter {
  readonly name = "gemini-cli";
  private readonly binary: string;
  private readonly headraceHome?: string;
  private readonly timeoutMs: number;

  constructor(options: GeminiCliAdapterOptions = {}) {
    this.binary = options.binary ?? process.env.HEADRACE_GEMINI_BIN ?? "gemini";
    this.headraceHome = options.headraceHome;
    this.timeoutMs = options.timeoutMs ?? 120_000;
  }

  supports(account: AccountRecord): boolean {
    return account.adapterKind === "gemini_cli";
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

    let geminiHome: string;
    try {
      geminiHome = ensureIsolatedAccountHome(account, "gemini", this.headraceHome);
    } catch (err) {
      return {
        ok: false,
        error: {
          accountId: account.id,
          provider: account.provider,
          httpStatus: 401,
          code: "account_misconfigured",
          message: err instanceof Error ? err.message : String(err),
        },
      };
    }

    const prompt = formatMessagesAsPrompt(request.messages);
    const args = ["--output-format", "json", "--model", safeModel];

    try {
      const proc = await withEphemeralEmptyCwd((emptyCwd) =>
        spawnCliProcess({
          binary: this.binary,
          args,
          cwd: emptyCwd,
          env: buildScrubbedCliEnv({
            ...isolatedXdgEnv(geminiHome),
            GEMINI_CLI_HOME: geminiHome,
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
            message: "Gemini CLI invocation aborted by caller.",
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
            message: `Gemini CLI timed out after ${this.timeoutMs}ms.`,
          },
        };
      }

      if (proc.truncated) {
        // Output hit the capture cap; a cut-off response must never be returned as success.
        return {
          ok: false,
          error: {
            accountId: account.id,
            provider: account.provider,
            httpStatus: 502,
            modelId: safeModel,
            message: "Gemini CLI output exceeded the capture limit and was truncated.",
          },
        };
      }

      if (proc.exitCode !== 0) {
        return {
          ok: false,
          error: {
            accountId: account.id,
            provider: account.provider,
            modelId: safeModel,
            message: (proc.stderr.trim() || `Gemini CLI exited with code ${proc.exitCode}`).slice(
              0,
              400,
            ),
          },
        };
      }

      let content = proc.stdout.trim();
      let promptTokens = Math.ceil(prompt.length / 4);
      let completionTokens = Math.ceil(content.length / 4);

      try {
        const parsed = JSON.parse(content) as {
          response?: unknown;
          text?: unknown;
          stats?: {
            models?: Record<string, { tokens?: { prompt?: number; candidates?: number } }>;
          };
        };
        if (typeof parsed.response === "string") content = parsed.response;
        else if (typeof parsed.text === "string") content = parsed.text;
        const modelStats = parsed.stats?.models?.[safeModel]?.tokens;
        if (typeof modelStats?.prompt === "number") promptTokens = modelStats.prompt;
        if (typeof modelStats?.candidates === "number") completionTokens = modelStats.candidates;
      } catch {
        // Plain text fallback if CLI emitted non-JSON output.
      }

      return {
        ok: true,
        response: {
          id: `chatcmpl_gemini_${randomUUID().slice(0, 10)}`,
          model: safeModel,
          content,
          finishReason: "stop",
          usage: {
            promptTokens,
            completionTokens,
            totalTokens: promptTokens + completionTokens,
          },
        },
      };
    } catch (err) {
      return {
        ok: false,
        error: {
          accountId: account.id,
          provider: account.provider,
          modelId: safeModel,
          message: `Failed to spawn Gemini CLI '${this.binary}': ${err instanceof Error ? err.message : String(err)}`,
        },
      };
    }
  }
}
