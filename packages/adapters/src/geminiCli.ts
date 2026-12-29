import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { type AccountRecord, assertSafeConfigDir, redactPotentialSecrets } from "@headrace/core";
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

export interface ParsedGeminiJsonOutput {
  content?: string;
  promptTokens?: number;
  completionTokens?: number;
  errorText?: string;
  /** True when a structured Gemini JSON envelope (response/text/error/stats/session_id) was parsed. */
  structuredEnvelope?: boolean;
}

/**
 * Parses Gemini CLI `--output-format json` stdout/stderr payloads, cleanly extracting
 * assistant text, token counts, and structured `{ error: { type, message } }` errors
 * (including when preceded by CLI info lines).
 */
const MAX_FALLBACK_PARSE_BYTES = 8 * 1024 * 1024; // 8 MiB cumulative synchronous parse budget

interface CodeFenceMarker {
  char: "`" | "~";
  len: number;
  rest: string;
}

function parseCodeFenceMarker(line: string): CodeFenceMarker | null {
  let i = 0;
  while (i < line.length && i < 3 && line[i] === " ") i += 1;
  const ch = line[i];
  if (ch !== "`" && ch !== "~") return null;
  let len = 0;
  while (i + len < line.length && line[i + len] === ch) len += 1;
  if (len < 3) return null;
  return { char: ch, len, rest: line.slice(i + len) };
}

function extractGeminiErrorText(obj: Record<string, unknown>): string | undefined {
  if (typeof obj.error === "string" && obj.error.trim()) {
    return obj.error.trim();
  }
  if (obj.error && typeof obj.error === "object" && !Array.isArray(obj.error)) {
    const errObj = obj.error as { message?: unknown; type?: unknown };
    if (typeof errObj.message === "string" && errObj.message.trim()) {
      return errObj.message.trim();
    }
    if (typeof errObj.type === "string" && errObj.type.trim()) {
      return errObj.type.trim();
    }
  }
  return undefined;
}

function extractGeminiContent(obj: Record<string, unknown>): string | undefined {
  if (typeof obj.response === "string") return obj.response;
  if (typeof obj.text === "string") return obj.text;
  return undefined;
}

function hasGeminiStatsObject(obj: Record<string, unknown>): boolean {
  return Boolean(obj.stats && typeof obj.stats === "object" && !Array.isArray(obj.stats));
}

function isGeminiStructuredEnvelope(obj: Record<string, unknown>): boolean {
  return (
    extractGeminiErrorText(obj) !== undefined ||
    extractGeminiContent(obj) !== undefined ||
    hasGeminiStatsObject(obj) ||
    typeof obj.session_id === "string"
  );
}

export function parseGeminiJsonOutput(raw: string, safeModel?: string): ParsedGeminiJsonOutput {
  const trimmed = raw.trim();
  if (!trimmed) return {};

  const tryParse = (candidate: string): Record<string, unknown> | null => {
    try {
      const val = JSON.parse(candidate);
      return val && typeof val === "object" && !Array.isArray(val)
        ? (val as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  };

  let parsed = tryParse(trimmed);
  if (!parsed) {
    // Only consider top-level (column-0) JSON objects outside CommonMark fenced code blocks so
    // leading braced log lines, multi-JSON streams, and deeply nested pretty-printed payloads
    // parse in O(k) bounded work while inline/fenced JSON snippets in plain prose are ignored.
    const startOffsets: number[] = [];
    const endOffsets: number[] = [];
    let offset = 0;
    let openFence: { char: "`" | "~"; len: number } | null = null;
    const lines = trimmed.split(/\r?\n/);
    for (let idx = 0; idx < lines.length; idx += 1) {
      const line = lines[idx] ?? "";
      const trimEnd = line.trimEnd();
      const fence = parseCodeFenceMarker(line);
      if (openFence) {
        if (
          fence &&
          fence.char === openFence.char &&
          fence.len >= openFence.len &&
          fence.rest.trim() === ""
        ) {
          openFence = null;
        }
      } else if (fence && (fence.char === "~" || !fence.rest.includes("`"))) {
        openFence = { char: fence.char, len: fence.len };
      } else {
        if (line.startsWith("{")) {
          startOffsets.push(offset);
          if (trimEnd.endsWith("}")) {
            endOffsets.push(offset + trimEnd.length - 1);
          }
        } else if (trimEnd === "}") {
          endOffsets.push(offset + trimEnd.length - 1);
        }
      }
      offset += line.length + 1;
      if (trimmed[offset - 1] === "\r" && trimmed[offset] === "\n") {
        offset += 1;
      }
    }

    const recentStarts = startOffsets.slice(-16);
    let emptyContentFallback: Record<string, unknown> | undefined;
    let statsFallback: Record<string, unknown> | undefined;
    let attempts = 0;
    let parsedBytes = 0;
    outer: for (let si = recentStarts.length - 1; si >= 0; si -= 1) {
      const s = recentStarts[si];
      if (s === undefined) continue;
      // Binary search for the smallest closing offset strictly greater than s so each
      // complete JSON object is parsed in 1 attempt (O(k) across multi-JSON streams).
      let lo = 0;
      let hi = endOffsets.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if ((endOffsets[mid] ?? -1) <= s) lo = mid + 1;
        else hi = mid;
      }
      let triedForStart = 0;
      for (let ei = lo; ei < endOffsets.length && triedForStart < 4; ei += 1) {
        const e = endOffsets[ei];
        if (e === undefined || e <= s) continue;
        const sliceLen = e + 1 - s;
        if (parsedBytes >= MAX_FALLBACK_PARSE_BYTES) break outer;
        if (parsedBytes + sliceLen > MAX_FALLBACK_PARSE_BYTES) break;
        triedForStart += 1;
        attempts += 1;
        if (attempts > 48) break outer;
        parsedBytes += sliceLen;
        const cand = tryParse(trimmed.slice(s, e + 1));
        if (cand) {
          const candErr = extractGeminiErrorText(cand);
          const candContent = extractGeminiContent(cand);
          if (candErr !== undefined || (candContent !== undefined && candContent.trim() !== "")) {
            parsed = cand;
            break outer;
          }
          if (!emptyContentFallback && candContent !== undefined) {
            emptyContentFallback = cand;
          } else if (
            !statsFallback &&
            (hasGeminiStatsObject(cand) || typeof cand.session_id === "string")
          ) {
            statsFallback = cand;
          }
          // Once a complete JSON object closes at `e`, no longer slice starting at `s` can be valid JSON.
          break;
        }
      }
    }
    if (!parsed) {
      parsed = emptyContentFallback ?? statsFallback ?? null;
    }
  }
  if (!parsed) return {};

  const errorText = extractGeminiErrorText(parsed);
  const content = extractGeminiContent(parsed);

  let promptTokens: number | undefined;
  let completionTokens: number | undefined;
  if (
    safeModel &&
    parsed.stats &&
    typeof parsed.stats === "object" &&
    !Array.isArray(parsed.stats)
  ) {
    const models = (
      parsed.stats as {
        models?: unknown;
      }
    ).models;
    const modelEntry =
      models &&
      typeof models === "object" &&
      !Array.isArray(models) &&
      Object.hasOwn(models, safeModel)
        ? (models as Record<string, { tokens?: { prompt?: unknown; candidates?: unknown } }>)[
            safeModel
          ]
        : undefined;
    const modelStats = modelEntry?.tokens;
    if (
      typeof modelStats?.prompt === "number" &&
      Number.isFinite(modelStats.prompt) &&
      modelStats.prompt >= 0
    ) {
      promptTokens = modelStats.prompt;
    }
    if (
      typeof modelStats?.candidates === "number" &&
      Number.isFinite(modelStats.candidates) &&
      modelStats.candidates >= 0
    ) {
      completionTokens = modelStats.candidates;
    }
  }

  return {
    ...(content !== undefined ? { content } : {}),
    ...(promptTokens !== undefined ? { promptTokens } : {}),
    ...(completionTokens !== undefined ? { completionTokens } : {}),
    ...(errorText !== undefined ? { errorText } : {}),
    ...(isGeminiStructuredEnvelope(parsed) ? { structuredEnvelope: true } : {}),
  };
}

export interface GeminiCliAdapterOptions {
  binary?: string;
  headraceHome?: string;
  timeoutMs?: number;
  /** Override for Gemini's system policies directory (tests). */
  systemPoliciesDir?: string;
}

/**
 * Adapter for the official Google Gemini CLI (`gemini`).
 * Supports isolated-vault accounts (0700 `GEMINI_CLI_HOME` inside `$HEADRACE_HOME/vault`)
 * as well as host-authenticated accounts (`useHostHome: true` or validated `configDir`)
 * while always enforcing an ephemeral empty `0700` cwd and an admin-tier deny-all tool policy.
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

  private resolveGeminiHomeAndEnv(account: AccountRecord): {
    policyDir: string;
    env: NodeJS.ProcessEnv;
  } {
    const hostHome = path.resolve(process.env.HOME ?? os.homedir());
    const defaultHostGeminiDir = path.resolve(hostHome, ".gemini");

    if (account.useHostHome === true || account.configDir) {
      const resolvedConfigDir = account.configDir
        ? assertSafeConfigDir(account.configDir, hostHome)
        : defaultHostGeminiDir;
      // Always store Headrace's deny-all policy inside Headrace's private 0700 vault dir so
      // host `~/.gemini` is never mutated.
      const policyDir = ensureIsolatedAccountHome(account, "gemini", this.headraceHome);

      // Gemini CLI resolves its state directory as `path.join(GEMINI_CLI_HOME || HOME, ".gemini")`.
      // Leave `GEMINI_CLI_HOME` unset for the default host `~/.gemini` profile so it uses host
      // `~/.gemini/settings.json` and `~/.gemini/oauth_creds.json` directly.
      if (resolvedConfigDir === defaultHostGeminiDir) {
        return {
          policyDir,
          env: buildScrubbedCliEnv({}),
        };
      }

      const isDotGeminiLeaf = path.basename(resolvedConfigDir) === ".gemini";
      const geminiCliHome = isDotGeminiLeaf ? path.dirname(resolvedConfigDir) : resolvedConfigDir;
      const resolvedGeminiCliHome = path.resolve(geminiCliHome);
      if (resolvedGeminiCliHome === hostHome) {
        return {
          policyDir,
          env: buildScrubbedCliEnv({}),
        };
      }
      const safeGeminiCliHome = isDotGeminiLeaf
        ? assertSafeConfigDir(geminiCliHome, hostHome)
        : resolvedGeminiCliHome;
      return {
        policyDir,
        env: buildScrubbedCliEnv({ GEMINI_CLI_HOME: safeGeminiCliHome }),
      };
    }

    // Standard isolated-vault mode: strictly enforces vaultDir traversal & symlink guards.
    const geminiHome = ensureIsolatedAccountHome(account, "gemini", this.headraceHome);
    return {
      policyDir: geminiHome,
      env: buildScrubbedCliEnv({
        ...isolatedXdgEnv(geminiHome),
        GEMINI_CLI_HOME: geminiHome,
      }),
    };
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

    let policyDir: string;
    let geminiEnv: NodeJS.ProcessEnv;
    try {
      const resolved = this.resolveGeminiHomeAndEnv(account);
      policyDir = resolved.policyDir;
      geminiEnv = resolved.env;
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
      policyPath = writeGeminiDenyAllPolicy(policyDir);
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
          env: geminiEnv,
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
        const stderrErr = parseGeminiJsonOutput(proc.stderr, safeModel).errorText;
        if (stderrErr) {
          return {
            ok: false,
            error: {
              accountId: account.id,
              provider: account.provider,
              modelId: safeModel,
              message: redactPotentialSecrets(stderrErr).slice(0, 400),
            },
          };
        }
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
        const stderrParsed = parseGeminiJsonOutput(proc.stderr, safeModel);
        const stdoutParsed = parseGeminiJsonOutput(proc.stdout, safeModel);
        const errMsg =
          stderrParsed.errorText ??
          stdoutParsed.errorText ??
          (proc.stderr.trim() ||
            proc.stdout.trim() ||
            `Gemini CLI exited with code ${proc.exitCode}`);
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

      const rawStdout = proc.stdout.trim();
      const parsed = parseGeminiJsonOutput(rawStdout, safeModel);
      if (parsed.errorText && (!parsed.content || parsed.content.trim() === "")) {
        return {
          ok: false,
          error: {
            accountId: account.id,
            provider: account.provider,
            modelId: safeModel,
            message: redactPotentialSecrets(parsed.errorText).slice(0, 400),
          },
        };
      }
      if (parsed.content === undefined) {
        const stderrErr = parseGeminiJsonOutput(proc.stderr, safeModel).errorText;
        if (stderrErr) {
          return {
            ok: false,
            error: {
              accountId: account.id,
              provider: account.provider,
              modelId: safeModel,
              message: redactPotentialSecrets(stderrErr).slice(0, 400),
            },
          };
        }
        if (parsed.structuredEnvelope) {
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
      }

      const content = parsed.content ?? rawStdout;
      const promptTokens = parsed.promptTokens ?? Math.ceil(prompt.length / 4);
      const completionTokens = parsed.completionTokens ?? Math.ceil(content.length / 4);

      if (content.trim() === "") {
        const stderrErr = parseGeminiJsonOutput(proc.stderr, safeModel).errorText;
        if (stderrErr) {
          return {
            ok: false,
            error: {
              accountId: account.id,
              provider: account.provider,
              modelId: safeModel,
              message: redactPotentialSecrets(stderrErr).slice(0, 400),
            },
          };
        }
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
