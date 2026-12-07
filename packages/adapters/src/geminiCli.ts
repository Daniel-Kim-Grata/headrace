import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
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

/**
 * Admin-tier (highest priority) Gemini CLI policy that denies every built-in and MCP tool, so
 * gateway completions are text-in/text-out and the model cannot read files, search the web,
 * or call MCP servers.
 */
export const GEMINI_DENY_ALL_POLICY = `# Written by Headrace: gateway completions run with no tools.
[[rule]]
toolName = "*"
decision = "deny"
priority = 999

[[rule]]
toolName = "*"
mcpName = "*"
decision = "deny"
priority = 999
`;

/**
 * Ensures the deny-all policy exists in the account's isolated Gemini home (0600, no
 * symlinks). Concurrent completions share the file, so it is never truncated in place:
 * an identical file is left alone, otherwise a private temp file is written, fsynced and
 * atomically renamed over the target. Readers always see either the old or the new
 * complete policy, never an empty one.
 */
export function writeGeminiDenyAllPolicy(geminiHome: string): string {
  const policyPath = path.join(geminiHome, "headrace-deny-all-tools.toml");
  try {
    const st = fs.lstatSync(policyPath);
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing symlinked Gemini policy path: ${policyPath}`);
    }
    if (
      st.isFile() &&
      (st.mode & 0o777) === 0o600 &&
      fs.readFileSync(policyPath, "utf8") === GEMINI_DENY_ALL_POLICY
    ) {
      return policyPath;
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }

  const tmpPath = `${policyPath}.tmp.${process.pid}.${randomUUID()}`;
  const fd = fs.openSync(
    tmpPath,
    fs.constants.O_WRONLY |
      fs.constants.O_CREAT |
      fs.constants.O_EXCL |
      (fs.constants.O_NOFOLLOW ?? 0),
    0o600,
  );
  try {
    try {
      fs.fchmodSync(fd, 0o600);
      fs.writeSync(fd, GEMINI_DENY_ALL_POLICY, 0, "utf8");
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup failure.
    }
    throw err;
  }
  try {
    fs.renameSync(tmpPath, policyPath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup failure.
    }
    throw err;
  }
  return policyPath;
}

/**
 * Builds the `gemini` argv for a tool-less gateway completion. The deny-all policy is passed
 * via `--admin-policy` and also via `--policy` as a fallback: gemini-cli loads the shared path
 * at admin tier, and the `--policy` copy only matters if `--admin-policy` were skipped (which
 * Headrace refuses to run with anyway).
 */
export function buildGeminiArgs(safeModel: string, policyPath: string): string[] {
  return [
    "--output-format",
    "json",
    "--admin-policy",
    policyPath,
    "--policy",
    policyPath,
    "--model",
    safeModel,
  ];
}

/** Gemini CLI's system policies directory (mirrors gemini-cli `Storage.getSystemPoliciesDir`). */
export function geminiSystemPoliciesDir(platform: NodeJS.Platform = process.platform): string {
  if (platform === "darwin") return "/Library/Application Support/GeminiCli/policies";
  if (platform === "win32") return "C:\\ProgramData\\gemini-cli\\policies";
  return "/etc/gemini-cli/policies";
}

/**
 * Gemini CLI silently ignores `--admin-policy` when its system policies directory contains
 * any `*.toml` file. Returns the reason to refuse the run in that case (fail closed), or null.
 */
export function geminiAdminPolicyBlocker(systemPoliciesDir: string): string | null {
  let entries: string[];
  try {
    entries = fs.readdirSync(systemPoliciesDir);
  } catch {
    // Missing or unreadable: gemini-cli cannot read it either and keeps --admin-policy.
    return null;
  }
  if (entries.some((f) => f.endsWith(".toml"))) {
    return `Gemini system policies in ${systemPoliciesDir} would override Headrace's deny-all tool policy; refusing to run tool-enabled.`;
  }
  return null;
}

/** Gemini CLI stderr text that means a policy file was skipped or failed to load. */
const GEMINI_POLICY_FAILURE_PATTERN =
  /Ignoring --admin-policy|Policy file (error|warning)|TOML parsing failed/i;

export interface GeminiCliAdapterOptions {
  binary?: string;
  headraceHome?: string;
  timeoutMs?: number;
  /** Override for Gemini's system policies directory (tests). */
  systemPoliciesDir?: string;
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
  private readonly systemPoliciesDir: string;

  constructor(options: GeminiCliAdapterOptions = {}) {
    this.binary = options.binary ?? process.env.HEADRACE_GEMINI_BIN ?? "gemini";
    this.headraceHome = options.headraceHome;
    this.timeoutMs = options.timeoutMs ?? 120_000;
    this.systemPoliciesDir = options.systemPoliciesDir ?? geminiSystemPoliciesDir();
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
          localCode: "account_misconfigured",
          message: err instanceof Error ? err.message : String(err),
        },
      };
    }

    const prompt = formatMessagesAsPrompt(request.messages);
    const policyBlocker = geminiAdminPolicyBlocker(this.systemPoliciesDir);
    if (policyBlocker) {
      return {
        ok: false,
        error: {
          accountId: account.id,
          provider: account.provider,
          httpStatus: 500,
          localCode: "account_misconfigured",
          message: policyBlocker,
        },
      };
    }

    let policyPath: string;
    try {
      policyPath = writeGeminiDenyAllPolicy(geminiHome);
    } catch (err) {
      return {
        ok: false,
        error: {
          accountId: account.id,
          provider: account.provider,
          httpStatus: 500,
          localCode: "account_misconfigured",
          message: `Could not write Gemini tool policy: ${err instanceof Error ? err.message : String(err)}`,
        },
      };
    }
    const args = buildGeminiArgs(safeModel, policyPath);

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

      if (GEMINI_POLICY_FAILURE_PATTERN.test(proc.stderr)) {
        // The deny-all policy was skipped or failed to load: never return that run's output.
        return {
          ok: false,
          error: {
            accountId: account.id,
            provider: account.provider,
            httpStatus: 500,
            localCode: "account_misconfigured",
            modelId: safeModel,
            message:
              "Gemini CLI did not load Headrace's deny-all tool policy; refusing the response.",
          },
        };
      }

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
              "Gemini CLI output was truncated (capture limit reached or still streaming after the CLI exited).",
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
            message: "Gemini CLI exited without producing a response.",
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
            message: "Gemini CLI produced no assistant response.",
          },
        };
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
