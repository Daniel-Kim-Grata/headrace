import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  type AccountRecord,
  HEADRACE_VERSION,
  type QuotaSnapshot,
  type QuotaWindow,
  type QuotaWindowKind,
  assertSafeConfigDir,
  redactPotentialSecrets,
  scrubSensitiveTelemetryText,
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
const MAX_ROLLOUT_TAIL_BYTES = 256 * 1024; // 256 KiB bounded tail for 500MB+ rollouts
const MAX_ROLLOUT_FILES = 60;

function statRegularFileNoFollow(filePath: string): fs.Stats | null {
  try {
    const st = fs.lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile()) return null;
    return st;
  } catch {
    return null;
  }
}

function readBoundedTailUtf8(
  filePath: string,
  maxBytes: number,
): { text: string; size: number; mtimeMs: number } | null {
  let fd: number;
  try {
    fd = fs.openSync(
      filePath,
      fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0),
    );
  } catch {
    return null;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return null;
    if (stat.size === 0) return { text: "", size: 0, mtimeMs: stat.mtimeMs };
    const bytesToRead = Math.min(stat.size, maxBytes);
    const offset = stat.size - bytesToRead;
    const buf = Buffer.alloc(bytesToRead);
    const bytesRead = fs.readSync(fd, buf, 0, bytesToRead, offset);
    let text = buf.subarray(0, bytesRead).toString("utf8");
    if (offset > 0) {
      const nl = text.indexOf("\n");
      text = nl >= 0 ? text.slice(nl + 1) : "";
    }
    return { text, size: stat.size, mtimeMs: stat.mtimeMs };
  } catch {
    return null;
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // Ignore close failure.
    }
  }
}

function parseEventTimestampMs(raw: unknown): number | undefined {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return raw < 1_000_000_000_000 ? Math.round(raw * 1000) : Math.round(raw);
  }
  if (typeof raw === "string" && raw.trim()) {
    const ms = Date.parse(raw.trim());
    if (Number.isFinite(ms)) return ms;
  }
  return undefined;
}

function collectCodexRolloutFiles(
  sessionsRoot: string,
  maxFiles: number,
): Array<{ filePath: string; mtimeMs: number }> {
  const results: Array<{ filePath: string; mtimeMs: number }> = [];
  try {
    const rootStat = fs.lstatSync(sessionsRoot);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return results;
  } catch {
    return results;
  }

  const walk = (dir: string, depth: number): void => {
    if (depth > 5 || results.length >= maxFiles * 3) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => b.name.localeCompare(a.name));
    for (const entry of entries) {
      if (results.length >= maxFiles * 3) break;
      if (entry.isSymbolicLink()) continue;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath, depth + 1);
      } else if (
        entry.isFile() &&
        entry.name.startsWith("rollout-") &&
        entry.name.endsWith(".jsonl")
      ) {
        const fstat = statRegularFileNoFollow(fullPath);
        if (fstat) {
          results.push({ filePath: fullPath, mtimeMs: fstat.mtimeMs });
        }
      }
    }
  };

  walk(sessionsRoot, 0);
  results.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return results.slice(0, maxFiles);
}

function isCodexBucketExpired(bucket: unknown, nowMs: number): boolean {
  if (!bucket || typeof bucket !== "object" || Array.isArray(bucket)) return false;
  const rec = bucket as Record<string, unknown>;
  const resetMs = parseEventTimestampMs(rec.resets_at ?? rec.resetsAt);
  return resetMs !== undefined && resetMs <= nowMs;
}

function filterActiveCodexRateLimits(
  rawLimits: Record<string, unknown>,
  nowMs: number,
): Record<string, unknown> {
  const filtered: Record<string, unknown> = { ...rawLimits };
  if (isCodexBucketExpired(filtered.primary, nowMs)) {
    filtered.primary = null;
  }
  if (isCodexBucketExpired(filtered.secondary, nowMs)) {
    filtered.secondary = null;
  }
  return filtered;
}

/**
 * Zero-spawn Codex quota fallback reading bounded 256 KiB reverse-tails of recent
 * `<codexHome>/sessions/STAR/rollout-*.jsonl` files for `event_msg:token_count`
 * snake_case `rate_limits` snapshots. Never reads credential files or full 500MB rollouts.
 */
export function readCodexRolloutQuota(codexHome: string, nowMs = Date.now()): QuotaSnapshot | null {
  const sessionsRoot = path.join(codexHome, "sessions");
  const rolloutFiles = collectCodexRolloutFiles(sessionsRoot, MAX_ROLLOUT_FILES);
  if (rolloutFiles.length === 0) return null;

  const bestByKind = new Map<QuotaWindowKind, { tsMs: number; window: QuotaWindow }>();
  let newestTsMs = Number.NEGATIVE_INFINITY;
  let latestLimitReached: string | undefined;

  for (const file of rolloutFiles) {
    // Once both burst_5h and weekly are populated from newer rollouts, skip strictly older files.
    const burstBest = bestByKind.get("burst_5h");
    const weeklyBest = bestByKind.get("weekly");
    if (burstBest && weeklyBest && file.mtimeMs < Math.min(burstBest.tsMs, weeklyBest.tsMs)) {
      break;
    }

    const tail = readBoundedTailUtf8(file.filePath, MAX_ROLLOUT_TAIL_BYTES);
    if (!tail || !tail.text) continue;

    let extractedFreshSnapshotInFile = false;
    const lines = tail.text.split("\n");
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i];
      if (!line || !line.includes("token_count")) continue;
      let obj: Record<string, unknown>;
      try {
        const parsed = JSON.parse(line);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
        obj = parsed as Record<string, unknown>;
      } catch {
        continue;
      }

      if (obj.type !== "event_msg") continue;
      const payload =
        obj.payload && typeof obj.payload === "object" && !Array.isArray(obj.payload)
          ? (obj.payload as Record<string, unknown>)
          : undefined;
      if (!payload || payload.type !== "token_count") continue;

      const rawLimits =
        payload.rate_limits &&
        typeof payload.rate_limits === "object" &&
        !Array.isArray(payload.rate_limits)
          ? (payload.rate_limits as Record<string, unknown>)
          : payload.rateLimits &&
              typeof payload.rateLimits === "object" &&
              !Array.isArray(payload.rateLimits)
            ? (payload.rateLimits as Record<string, unknown>)
            : undefined;
      if (!rawLimits) continue;

      const activeLimits = filterActiveCodexRateLimits(rawLimits, nowMs);
      const eventTsMs = parseEventTimestampMs(obj.timestamp ?? payload.timestamp) ?? file.mtimeMs;
      const eventTsIso = new Date(eventTsMs).toISOString();
      const snap = parseCliQuotaPayload("openai", { rate_limits: activeLimits }, nowMs);
      if (snap.windows.length === 0) continue;

      extractedFreshSnapshotInFile = true;
      if (eventTsMs > newestTsMs) {
        newestTsMs = eventTsMs;
        if (snap.limitReached) {
          latestLimitReached = snap.limitReached;
        }
      }

      for (const win of snap.windows) {
        const taggedWin: QuotaWindow = { ...win, capturedAt: eventTsIso };
        const prev = bestByKind.get(win.kind);
        // Scanning reverse-tail (newest lines first): strict `>` preserves later lines on equal timestamps.
        if (!prev || eventTsMs > prev.tsMs) {
          bestByKind.set(win.kind, { tsMs: eventTsMs, window: taggedWin });
        }
      }
      // Single-window plans (e.g. Codex ProMax with secondary: null) report all active windows
      // in the latest non-null snapshot; stop once extracted instead of scanning 60 older files.
      if (
        (bestByKind.has("burst_5h") && bestByKind.has("weekly")) ||
        rawLimits.secondary === null
      ) {
        break;
      }
    }

    if (extractedFreshSnapshotInFile && bestByKind.size > 0) {
      break;
    }
  }

  if (bestByKind.size === 0) return null;

  return {
    capturedAt: new Date(Number.isFinite(newestTsMs) ? newestTsMs : nowMs).toISOString(),
    source: "local_telemetry",
    windows: [...bestByKind.values()].map((v) => v.window),
    ...(latestLimitReached ? { limitReached: latestLimitReached } : {}),
  };
}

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

  private resolveCodexHomeAndEnv(account: AccountRecord): {
    codexHome: string;
    env: NodeJS.ProcessEnv;
    isHostManaged: boolean;
  } {
    const hostHome = process.env.HOME ?? os.homedir();
    if (account.useHostHome === true) {
      const codexHome = account.configDir
        ? assertSafeConfigDir(account.configDir, hostHome)
        : path.join(hostHome, ".codex");
      return {
        codexHome,
        env: buildScrubbedCliEnv({ CODEX_HOME: codexHome }),
        isHostManaged: true,
      };
    }

    if (account.configDir) {
      const codexHome = assertSafeConfigDir(account.configDir, hostHome);
      return {
        codexHome,
        env: buildScrubbedCliEnv({ CODEX_HOME: codexHome }),
        isHostManaged: true,
      };
    }

    // Standard isolated-vault mode: strictly enforces vaultDir traversal & symlink guards.
    const codexHome = ensureIsolatedAccountHome(account, "codex", this.headraceHome);
    return {
      codexHome,
      env: buildCodexEnv(codexHome),
      isHostManaged: false,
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

    let codexEnv: NodeJS.ProcessEnv;
    try {
      const resolved = this.resolveCodexHomeAndEnv(account);
      codexEnv = resolved.env;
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
   * Zero-burn quota probe using `codex app-server --stdio` JSON-RPC (`account/rateLimits/read`),
   * parsing both `rateLimits` and `rateLimitsByLimitId.codex`, with a zero-spawn rollout JSONL
   * fallback (`readCodexRolloutQuota`) when `useHostHome` is active or `app-server` times out/fails.
   */
  async probeQuota(account: AccountRecord, timeoutMs = 10_000): Promise<QuotaProbeResult> {
    let codexHome: string;
    let probeEnv: NodeJS.ProcessEnv;
    try {
      const resolved = this.resolveCodexHomeAndEnv(account);
      codexHome = resolved.codexHome;
      probeEnv = resolved.env;
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }

    // Zero-spawn fast path when using host-home Codex profile with live rollout telemetry.
    if (account.useHostHome === true) {
      const rolloutQuota = readCodexRolloutQuota(codexHome);
      if (rolloutQuota && rolloutQuota.windows.length > 0) {
        return { ok: true, quota: rolloutQuota };
      }
    }

    const rpcResult = await this.probeViaAppServer(codexHome, probeEnv, timeoutMs);
    if (rpcResult.ok && rpcResult.quota.windows.length > 0) {
      return rpcResult;
    }

    // Fallback to zero-spawn rollout JSONL reverse-tail when app-server fails, times out,
    // or returns empty windows.
    const fallbackQuota = readCodexRolloutQuota(codexHome);
    if (fallbackQuota && fallbackQuota.windows.length > 0) {
      return { ok: true, quota: fallbackQuota };
    }

    return rpcResult;
  }

  private probeViaAppServer(
    codexHome: string,
    probeEnv: NodeJS.ProcessEnv,
    timeoutMs: number,
  ): Promise<QuotaProbeResult> {
    const spawnCwd = fs.existsSync(codexHome) ? codexHome : os.tmpdir();
    return new Promise<QuotaProbeResult>((resolve) => {
      const useProcessGroup = process.platform !== "win32";
      const child = spawn(this.binary, ["app-server", "--stdio"], {
        cwd: spawnCwd,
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
        finish({
          ok: false,
          error: scrubSensitiveTelemetryText(`Codex probe spawn failed: ${err.message}`),
        });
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
              finish({
                ok: false,
                error: scrubSensitiveTelemetryText(msg.error.message ?? "Codex initialize failed."),
              });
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
              finish({
                ok: false,
                error: scrubSensitiveTelemetryText(msg.error.message ?? "rateLimits/read failed."),
              });
              return;
            }
            const payload =
              msg.result && typeof msg.result === "object" && !Array.isArray(msg.result)
                ? (msg.result as Record<string, unknown>)
                : {};
            const quota: QuotaSnapshot = parseCliQuotaPayload("openai", payload);
            finish({ ok: true, quota });
            return;
          }
        }
      });

      child.once("close", (code) => {
        const cleanStderr = scrubSensitiveTelemetryText(redactPotentialSecrets(stderr.trim()));
        finish({
          ok: false,
          error: cleanStderr || `Codex app-server exited (code ${code}) before returning quota.`,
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
