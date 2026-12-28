import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  type AccountRecord,
  HEADRACE_VERSION,
  type QuotaSnapshot,
  redactPotentialSecrets,
} from "@headrace/core";
import {
  assertSafeModelId,
  buildScrubbedCliEnv,
  ensureIsolatedAccountHome,
  ensurePrivateCliHome,
  formatMessagesAsPrompt,
  isolatedXdgEnv,
  reapProcessGroup,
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

const MAX_PROBE_BUFFER_BYTES = 1024 * 1024; // 1 MiB

/**
 * Codex features disabled for gateway completions. `--sandbox read-only` only blocks
 * writes and network: with these tools enabled, the model could still read host files by
 * absolute path (`shell_tool`), load and return any readable image (`view_image`), or reach
 * connected apps, plugins, browsers or the desktop. Completions are text-in/text-out.
 * Unknown feature names make `codex exec` exit non-zero, so older CLIs fail closed.
 */
export const CODEX_COMPLETION_DISABLED_FEATURES: readonly string[] = [
  "shell_tool",
  "view_image",
  "apps",
  "plugins",
  "image_generation",
  "browser_use",
  "computer_use",
];

/** Builds the `codex exec` argv for a tool-less, non-persistent gateway completion. */
export function buildCodexExecArgs(safeModel: string): string[] {
  const args = ["exec", "--json", "--ephemeral", "--sandbox", "read-only", "--skip-git-repo-check"];
  for (const feature of CODEX_COMPLETION_DISABLED_FEATURES) {
    args.push("--disable", feature);
  }
  args.push("--model", safeModel, "-");
  return args;
}

/**
 * Scrubbed Codex environment: isolated `CODEX_HOME`, XDG dirs and a private vault-local
 * `HOME`, so host dotfiles (such as `~/.agents/skills`) never reach prompts sent to a pooled
 * account. Codex still renders its `CODEX_HOME` skills root, which sits under
 * `HEADRACE_HOME` (see SECURITY.md, Known Limitations).
 */
export function buildCodexEnv(codexHome: string): NodeJS.ProcessEnv {
  return buildScrubbedCliEnv({
    ...isolatedXdgEnv(codexHome),
    CODEX_HOME: codexHome,
    HOME: ensurePrivateCliHome(codexHome),
  });
}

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
            : redactPotentialSecrets(JSON.stringify(event)).slice(0, 300);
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

    if (type === "turn.completed") {
      if (event.usage && typeof event.usage === "object") {
        const usage = event.usage as {
          input_tokens?: unknown;
          output_tokens?: unknown;
        };
        if (typeof usage.input_tokens === "number") promptTokens += usage.input_tokens;
        if (typeof usage.output_tokens === "number") completionTokens += usage.output_tokens;
      }
      // Clear any earlier transient error once a subsequent turn completes cleanly with output.
      if (textParts.length > 0) {
        errorText = undefined;
      }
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
 * Runs each account in its own 0700 `CODEX_HOME` directory under `$HEADRACE_HOME/vault`,
 * executes completion turns inside a private empty `0700` cwd with `--sandbox read-only`,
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
          localCode: "account_misconfigured",
          message: err instanceof Error ? err.message : String(err),
        },
      };
    }

    let codexEnv: NodeJS.ProcessEnv;
    try {
      codexEnv = buildCodexEnv(codexHome);
    } catch (err) {
      return {
        ok: false,
        error: {
          accountId: account.id,
          provider: account.provider,
          httpStatus: 500,
          localCode: "account_misconfigured",
          message: err instanceof Error ? err.message : String(err),
        },
      };
    }

    const prompt = formatMessagesAsPrompt(request.messages);
    const args = buildCodexExecArgs(safeModel);

    try {
      const proc = await withEphemeralEmptyCwd((emptyCwd) =>
        spawnCliProcess({
          binary: this.binary,
          args,
          cwd: emptyCwd,
          env: codexEnv,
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
            modelId: safeModel,
            message: `Codex CLI timed out after ${this.timeoutMs}ms.`,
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
              "Codex CLI output was truncated (capture limit reached or still streaming after the CLI exited).",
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
            message: "Codex CLI exited without producing a response.",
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
            message: "Codex CLI produced no assistant response.",
          },
        };
      }
      const promptTokens = parsed.promptTokens || Math.ceil(prompt.length / 4);
      const completionTokens = parsed.completionTokens || Math.ceil(content.length / 4);

      return {
        ok: true,
        response: {
          id: `chatcmpl_codex_${randomUUID().slice(0, 10)}`,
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
          message: `Failed to spawn Codex CLI '${this.binary}': ${err instanceof Error ? err.message : String(err)}`,
        },
      };
    }
  }

  /**
   * Zero-burn quota probe using `codex app-server` JSON-RPC (`account/rateLimits/read`).
   * Spends zero prompt tokens, bounds stdout buffering, handles stdin EPIPE safely,
   * and escalates SIGTERM -> SIGKILL cleanly so no orphan process remains.
   */
  async probeQuota(account: AccountRecord, timeoutMs = 10_000): Promise<QuotaProbeResult> {
    let codexHome: string;
    try {
      codexHome = ensureIsolatedAccountHome(account, "codex", this.headraceHome);
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }

    let probeEnv: NodeJS.ProcessEnv;
    try {
      probeEnv = buildCodexEnv(codexHome);
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }

    return new Promise<QuotaProbeResult>((resolve) => {
      const useProcessGroup = process.platform !== "win32";
      const child = spawn(this.binary, ["app-server"], {
        cwd: codexHome,
        detached: useProcessGroup,
        env: probeEnv,
        stdio: ["pipe", "pipe", "pipe"],
      });

      child.stdin.on("error", () => {});

      let buffer = "";
      let stderr = "";
      let done = false;

      const signalTree = (sig: NodeJS.Signals) => {
        try {
          if (useProcessGroup && child.pid) {
            process.kill(-child.pid, sig);
          } else {
            child.kill(sig);
          }
        } catch {
          try {
            child.kill(sig);
          } catch {
            // Process already exited.
          }
        }
      };

      const writeLine = (obj: Record<string, unknown>) => {
        if (done || child.stdin.destroyed || !child.stdin.writable) return;
        child.stdin.write(`${JSON.stringify(obj)}\n`);
      };

      const finish = (res: QuotaProbeResult) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (!child.stdin.destroyed) {
          child.stdin.end();
        }
        if (!child.stdout.destroyed) child.stdout.destroy();
        if (!child.stderr.destroyed) child.stderr.destroy();
        signalTree("SIGTERM");
        if (useProcessGroup && child.pid) {
          // Resolve only after the whole process group is gone (SIGTERM, bounded grace,
          // SIGKILL) so SIGTERM-ignoring descendants cannot outlive a short-lived host.
          void reapProcessGroup(child.pid).then(
            () => resolve(res),
            () => resolve(res),
          );
          return;
        }
        const hardKill = setTimeout(() => signalTree("SIGKILL"), 1500);
        hardKill.unref();
        child.unref();
        resolve(res);
      };

      const timer = setTimeout(() => {
        finish({ ok: false, error: `Codex quota probe timed out after ${timeoutMs}ms.` });
      }, timeoutMs);

      child.once("error", (err) => {
        finish({ ok: false, error: `Codex probe spawn failed: ${err.message}` });
      });

      child.stderr.on("data", (d: Buffer) => {
        if (done) return;
        if (stderr.length < 4096) stderr += d.toString("utf8");
      });

      child.stdout.on("data", (d: Buffer) => {
        if (done) return;
        buffer += d.toString("utf8");
        if (Buffer.byteLength(buffer, "utf8") > MAX_PROBE_BUFFER_BYTES) {
          finish({ ok: false, error: "Codex quota probe exceeded 1 MiB stdout buffer limit." });
          return;
        }
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          if (done) return;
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
            writeLine({
              jsonrpc: "2.0",
              id: 2,
              method: "account/rateLimits/read",
              params: {},
            });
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

      writeLine({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { clientInfo: { name: "headrace", version: HEADRACE_VERSION } },
      });
    });
  }
}
