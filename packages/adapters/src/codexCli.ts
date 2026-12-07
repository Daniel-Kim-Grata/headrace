import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { AccountRecord, QuotaSnapshot } from "@headrace/core";
import {
  buildScrubbedCliEnv,
  ensureIsolatedAccountHome,
  formatMessagesAsPrompt,
  spawnCliProcess,
} from "./cliShared.js";
import { parseCliQuotaPayload } from "./parsers.js";
import type {
  AdapterExecutionResult,
  CompletionRequest,
  ProviderAdapter,
  QuotaProbeResult,
} from "./types.js";

export interface CodexCliAdapterOptions {
  binary?: string;
  headraceHome?: string;
  timeoutMs?: number;
}

/**
 * Parses Codex `exec --json` NDJSON output lines into final assistant text and token usage.
 */
export function parseCodexExecOutput(stdout: string): {
  content: string;
  promptTokens: number;
  completionTokens: number;
  errorText?: string;
} {
  const lines = stdout.split("\n").filter((l) => l.trim().length > 0);
  const textParts: string[] = [];
  let promptTokens = 0;
  let completionTokens = 0;
  let errorText: string | undefined;

  for (const line of lines) {
    let event: Record<string, unknown>;
    try {
      const parsed = JSON.parse(line);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      event = parsed as Record<string, unknown>;
    } catch {
      continue;
    }

    const type = typeof event.type === "string" ? event.type : "";
    if (type === "error" || type === "turn.failed") {
      const msg =
        typeof event.message === "string"
          ? event.message
          : event.error && typeof (event.error as { message?: unknown }).message === "string"
            ? (event.error as { message: string }).message
            : JSON.stringify(event).slice(0, 300);
      errorText = msg;
    }

    if (type === "item.completed" && event.item && typeof event.item === "object") {
      const item = event.item as { type?: unknown; text?: unknown };
      if (item.type === "agent_message" && typeof item.text === "string") {
        textParts.push(item.text);
      }
    }

    if (typeof event.text === "string" && type === "message") {
      textParts.push(event.text);
    }

    if (type === "turn.completed" && event.usage && typeof event.usage === "object") {
      const usage = event.usage as {
        input_tokens?: unknown;
        output_tokens?: unknown;
      };
      if (typeof usage.input_tokens === "number") promptTokens += usage.input_tokens;
      if (typeof usage.output_tokens === "number") completionTokens += usage.output_tokens;
    }
  }

  return {
    content: textParts.join("\n").trim(),
    promptTokens,
    completionTokens,
    errorText,
  };
}

/**
 * Isolated-vault adapter for the official OpenAI Codex CLI (`codex`).
 * Runs each account in its own 0700 `CODEX_HOME` directory under `$HEADRACE_HOME/vault`
 * and supports zero-burn quota telemetry via `codex app-server` (`account/rateLimits/read`).
 */
export class CodexCliAdapter implements ProviderAdapter {
  readonly name = "codex-cli";
  private readonly binary: string;
  private readonly headraceHome?: string;
  private readonly timeoutMs: number;

  constructor(options: CodexCliAdapterOptions = {}) {
    this.binary = options.binary ?? process.env.HEADRACE_CODEX_BIN ?? "codex";
    this.headraceHome = options.headraceHome;
    this.timeoutMs = options.timeoutMs ?? 120_000;
  }

  supports(account: AccountRecord): boolean {
    return account.adapterKind === "codex_cli";
  }

  async complete(
    account: AccountRecord,
    request: CompletionRequest,
    signal?: AbortSignal,
  ): Promise<AdapterExecutionResult> {
    let codexHome: string;
    try {
      codexHome = ensureIsolatedAccountHome(account, "codex", this.headraceHome);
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
    const args = ["exec", "--json", "--skip-git-repo-check", "--model", request.model, "-"];

    try {
      const proc = await spawnCliProcess({
        binary: this.binary,
        args,
        env: buildScrubbedCliEnv({ CODEX_HOME: codexHome }),
        stdinText: prompt,
        timeoutMs: this.timeoutMs,
        signal,
      });

      if (proc.aborted) {
        return {
          ok: false,
          error: {
            accountId: account.id,
            provider: account.provider,
            modelId: request.model,
            aborted: true,
            message: "Codex CLI invocation aborted by caller.",
          },
        };
      }

      const parsed = parseCodexExecOutput(proc.stdout);
      if (proc.timedOut) {
        return {
          ok: false,
          error: {
            accountId: account.id,
            provider: account.provider,
            httpStatus: 504,
            modelId: request.model,
            message: `Codex CLI timed out after ${this.timeoutMs}ms.`,
          },
        };
      }

      if (proc.exitCode !== 0 || parsed.errorText) {
        const errMsg =
          parsed.errorText ?? (proc.stderr.trim() || `Codex CLI exited with code ${proc.exitCode}`);
        return {
          ok: false,
          error: {
            accountId: account.id,
            provider: account.provider,
            modelId: request.model,
            message: errMsg.slice(0, 400),
          },
        };
      }

      const content = parsed.content || proc.stdout.trim();
      const promptTokens = parsed.promptTokens || Math.ceil(prompt.length / 4);
      const completionTokens = parsed.completionTokens || Math.ceil(content.length / 4);

      return {
        ok: true,
        response: {
          id: `chatcmpl_codex_${randomUUID().slice(0, 10)}`,
          model: request.model,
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
          modelId: request.model,
          message: `Failed to spawn Codex CLI '${this.binary}': ${err instanceof Error ? err.message : String(err)}`,
        },
      };
    }
  }

  /**
   * Zero-burn quota probe using `codex app-server` JSON-RPC (`account/rateLimits/read`).
   * Spends zero prompt tokens and shuts the ephemeral app-server down immediately.
   */
  async probeQuota(account: AccountRecord, timeoutMs = 10_000): Promise<QuotaProbeResult> {
    let codexHome: string;
    try {
      codexHome = ensureIsolatedAccountHome(account, "codex", this.headraceHome);
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }

    return new Promise<QuotaProbeResult>((resolve) => {
      const child = spawn(this.binary, ["app-server"], {
        env: buildScrubbedCliEnv({ CODEX_HOME: codexHome }),
        stdio: ["pipe", "pipe", "pipe"],
      });

      let buffer = "";
      let stderr = "";
      let done = false;

      const finish = (res: QuotaProbeResult) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        try {
          child.kill("SIGTERM");
        } catch {
          // Ignore already exited.
        }
        resolve(res);
      };

      const timer = setTimeout(() => {
        finish({ ok: false, error: `Codex quota probe timed out after ${timeoutMs}ms.` });
      }, timeoutMs);

      child.once("error", (err) => {
        finish({ ok: false, error: `Codex probe spawn failed: ${err.message}` });
      });

      child.stderr.on("data", (d: Buffer) => {
        if (stderr.length < 4096) stderr += d.toString("utf8");
      });

      child.stdout.on("data", (d: Buffer) => {
        buffer += d.toString("utf8");
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          let msg: { id?: unknown; result?: unknown; error?: { message?: string } };
          try {
            msg = JSON.parse(trimmed) as {
              id?: unknown;
              result?: unknown;
              error?: { message?: string };
            };
          } catch {
            continue;
          }

          if (msg.id === 1) {
            if (msg.error) {
              finish({ ok: false, error: msg.error.message ?? "Codex initialize failed." });
              return;
            }
            const req = JSON.stringify({
              jsonrpc: "2.0",
              id: 2,
              method: "account/rateLimits/read",
              params: {},
            });
            child.stdin.write(`${req}\n`);
          } else if (msg.id === 2) {
            if (msg.error) {
              finish({ ok: false, error: msg.error.message ?? "rateLimits/read failed." });
              return;
            }
            const payload =
              msg.result && typeof msg.result === "object"
                ? (msg.result as Record<string, unknown>)
                : {};
            const quota: QuotaSnapshot = parseCliQuotaPayload("openai", payload);
            finish({ ok: true, quota });
            return;
          }
        }
      });

      child.once("close", (code) => {
        finish({
          ok: false,
          error: stderr.trim() || `Codex app-server exited (code ${code}) before returning quota.`,
        });
      });

      const initReq = JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { clientInfo: { name: "headrace", version: "0.2.0" } },
      });
      child.stdin.write(`${initReq}\n`);
    });
  }
}
