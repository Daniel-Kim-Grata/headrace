import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import {
  type ProxyEnvTarget,
  type ProxyShellKind,
  type ProxyWrapTool,
  type RoutingPreset,
  VALID_PROXY_ROUTING_PRESETS,
  buildProxyChildLaunchPlan,
  buildProxyEnvSpec,
  normalizeProxyEnvTarget,
  normalizeProxyShellKind,
  normalizeProxyWrapTool,
  parseVirtualModelAlias,
  scrubProxySecrets,
} from "@headrace/core";
import { resolveLocalGatewayBridgeTarget } from "./mcpStdio.js";
import type { CliCommandIo } from "./v09Commands.js";

const HEALTH_CHECK_TIMEOUT_MS = 2_500;
const MAX_HEALTH_RESPONSE_BYTES = 64 * 1024;
const SAFE_MODEL_ID_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._:/@-]{0,127}$/;

const WRAP_VALUE_FLAGS = new Set([
  "gateway",
  "auth-token-file",
  "home",
  "plist-dir",
  "preset",
  "model",
]);

const WRAP_BOOLEAN_FLAGS = new Set(["no-health-check", "dry-run", "json"]);

export interface ProxySpawnResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  error?: NodeJS.ErrnoException;
}

export type ProxySpawnFn = (
  binary: string,
  args: readonly string[],
  options: { env: NodeJS.ProcessEnv; stdio: "inherit" },
) => Promise<ProxySpawnResult>;

export type ParsedWrapArgv =
  | {
      ok: true;
      tool: ProxyWrapTool;
      childArgs: string[];
      flags: {
        gateway?: string;
        authTokenFile?: string;
        home?: string;
        plistDir?: string;
        preset?: RoutingPreset;
        model?: string;
        noHealthCheck: boolean;
        dryRun: boolean;
        json: boolean;
      };
    }
  | { ok: false; error: string; showHelp?: boolean };

export interface RunWrapCommandDeps {
  env?: NodeJS.ProcessEnv;
  wrapEnv?: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
  spawnChild?: ProxySpawnFn;
  spawnWrap?: ProxySpawnFn;
  readTokenFile?: (filePath: string) => string;
}

export interface RunEnvCommandParams {
  flags: Record<string, string | boolean>;
  positionals: string[];
  homeOverride?: string;
  io: CliCommandIo;
  deps?: {
    env?: NodeJS.ProcessEnv;
    wrapEnv?: NodeJS.ProcessEnv;
    readTokenFile?: (filePath: string) => string;
  };
}

const WRAP_USAGE_TEXT = [
  "Usage: headrace wrap [headrace-options] <claude|codex> [tool-args...]",
  "",
  "Launches Claude Code or Codex CLI pointed at your local Headrace failover gateway,",
  "loading your 0600 vault bearer token strictly into child process memory (never printed)",
  "and unsetting ambient ANTHROPIC_API_KEY so dual-header mismatches never cause 401s.",
  "",
  "Headrace options (must appear before <claude|codex>):",
  "  --gateway <url>           Gateway URL (default: auto-discovered loopback plist or 127.0.0.1:7842)",
  "  --auth-token-file <path>  Explicit 0600 gateway bearer token file",
  "  --home <dir>              Override $HEADRACE_HOME directory",
  "  --plist-dir <dir>         Override macOS LaunchAgents directory for gateway discovery",
  "  --preset <preset>         Routing preset (balanced|drain_first|quality_first|conserve_cost)",
  "  --model <model>           Explicit model or virtual alias (e.g. headrace/drain_first)",
  "  --no-health-check         Skip GET /health preflight before launching child CLI",
  "  --dry-run                 Print redacted launch plan without spawning the child CLI",
  "  --json                    Emit dry-run launch plan as JSON",
  "  -h, --help                Show this help",
  "",
  "Examples:",
  "  headrace wrap claude --resume abc -p 'continue the migration'",
  "  headrace wrap --preset drain_first codex",
  "  headrace wrap --dry-run --json claude",
].join("\n");

function validateModelFlagValue(
  raw: string,
): { ok: true; value: string } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed || !SAFE_MODEL_ID_REGEX.test(trimmed)) {
    return { ok: false, error: `Invalid '--model' value '${raw}'.` };
  }
  if (trimmed.startsWith("headrace/")) {
    try {
      parseVirtualModelAlias(trimmed);
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : `Invalid virtual model '${raw}'.`,
      };
    }
  }
  return { ok: true, value: trimmed };
}

function validatePresetFlagValue(
  raw: string,
): { ok: true; value: RoutingPreset } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!VALID_PROXY_ROUTING_PRESETS.has(trimmed as RoutingPreset)) {
    return {
      ok: false,
      error: `Invalid '--preset' value '${raw}'. Expected one of: ${[...VALID_PROXY_ROUTING_PRESETS].join(", ")}.`,
    };
  }
  return { ok: true, value: trimmed as RoutingPreset };
}

/**
 * Dedicated wrapper argv parser intended to execute before global CLI `parseArgs`.
 * Parses leading Headrace options before `<claude|codex>` and forwards all trailing
 * flags and positional arguments verbatim to the child CLI without requiring `--`.
 * Also accepts an optional `--` delimiter immediately after the target tool name.
 */
export function parseWrapArgv(argv: readonly string[]): ParsedWrapArgv {
  const tokens = argv[0] === "wrap" ? argv.slice(1) : [...argv];
  const flags: {
    gateway?: string;
    authTokenFile?: string;
    home?: string;
    plistDir?: string;
    preset?: RoutingPreset;
    model?: string;
    noHealthCheck: boolean;
    dryRun: boolean;
    json: boolean;
  } = {
    noHealthCheck: false,
    dryRun: false,
    json: false,
  };

  let idx = 0;
  let forceNextTarget = false;

  while (idx < tokens.length) {
    const token = tokens[idx] ?? "";
    if (!forceNextTarget && token === "--") {
      forceNextTarget = true;
      idx += 1;
      break;
    }

    if (!forceNextTarget && (token === "--help" || token === "-h")) {
      return { ok: false, error: "", showHelp: true };
    }

    if (!forceNextTarget && token.startsWith("--")) {
      const body = token.slice(2);
      const eqIdx = body.indexOf("=");
      const flagName = eqIdx === -1 ? body : body.slice(0, eqIdx);
      const inlineValue = eqIdx === -1 ? undefined : body.slice(eqIdx + 1);

      if (WRAP_BOOLEAN_FLAGS.has(flagName)) {
        if (inlineValue !== undefined) {
          return {
            ok: false,
            error: `Flag '--${flagName}' does not accept a value.`,
          };
        }
        if (flagName === "no-health-check") flags.noHealthCheck = true;
        else if (flagName === "dry-run") flags.dryRun = true;
        else if (flagName === "json") flags.json = true;
        idx += 1;
        continue;
      }

      if (WRAP_VALUE_FLAGS.has(flagName)) {
        let value: string;
        if (inlineValue !== undefined) {
          value = inlineValue;
          idx += 1;
        } else {
          const next = tokens[idx + 1];
          if (next === undefined || next === "--" || next.startsWith("--")) {
            return {
              ok: false,
              error: `Flag '--${flagName}' requires a value.`,
            };
          }
          value = next;
          idx += 2;
        }

        if (!value.trim()) {
          return {
            ok: false,
            error: `Flag '--${flagName}' requires a non-empty value.`,
          };
        }

        if (flagName === "gateway") flags.gateway = value.trim();
        else if (flagName === "auth-token-file") flags.authTokenFile = value.trim();
        else if (flagName === "home") flags.home = value.trim();
        else if (flagName === "plist-dir") flags.plistDir = value.trim();
        else if (flagName === "preset") {
          const checked = validatePresetFlagValue(value);
          if (!checked.ok) return checked;
          flags.preset = checked.value;
        } else if (flagName === "model") {
          const checked = validateModelFlagValue(value);
          if (!checked.ok) return checked;
          flags.model = checked.value;
        }
        continue;
      }

      return {
        ok: false,
        error: `Unknown wrap option '--${flagName}'. Place tool-specific flags after <claude|codex> (e.g. headrace wrap claude --${flagName}).`,
      };
    }

    if (!forceNextTarget && token.startsWith("-") && token.length > 1) {
      return {
        ok: false,
        error: `Unknown wrap option '${token}'. Place tool-specific flags after <claude|codex> (e.g. headrace wrap claude ${token}).`,
      };
    }

    // Reached the target CLI positional.
    break;
  }

  const rawTool = tokens[idx];
  if (!rawTool) {
    return {
      ok: false,
      error: "Missing wrap target CLI. Usage: headrace wrap [options] <claude|codex> [args...]",
      showHelp: true,
    };
  }

  let tool: ProxyWrapTool;
  try {
    tool = normalizeProxyWrapTool(rawTool);
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : `Unsupported wrap target '${rawTool}'.`,
    };
  }

  let childArgs = tokens.slice(idx + 1);
  if (childArgs[0] === "--") {
    childArgs = childArgs.slice(1);
  }

  return {
    ok: true,
    tool,
    childArgs,
    flags,
  };
}

function signalToExitCode(signal: NodeJS.Signals): number {
  const signalsMap = os.constants.signals as Readonly<Record<string, number>>;
  const num = signalsMap[signal];
  if (typeof num === "number" && Number.isInteger(num) && num > 0) {
    return 128 + num;
  }
  return 128 + 1;
}

/**
 * Default child-process launcher for `headrace wrap`: uses `shell: false`,
 * `stdio: "inherit"`, handles async `spawn` `'error'` (`ENOENT`) cleanly without
 * crashing Node, and forwards `SIGINT`/`SIGTERM` cleanly to the child process.
 */
export function createDefaultProxySpawner(abortSignal?: AbortSignal): ProxySpawnFn {
  return (binary, args, options) =>
    new Promise<ProxySpawnResult>((resolve) => {
      let settled = false;
      let child: ReturnType<typeof spawn>;

      const cleanupListeners = () => {
        process.removeListener("SIGINT", onSigint);
        process.removeListener("SIGTERM", onSigterm);
        abortSignal?.removeEventListener("abort", onAbort);
      };

      const finish = (result: ProxySpawnResult) => {
        if (settled) return;
        settled = true;
        cleanupListeners();
        resolve(result);
      };

      const forwardSignal = (sig: NodeJS.Signals) => {
        try {
          child?.kill(sig);
        } catch {
          // Child already exited.
        }
      };

      const onSigint = () => forwardSignal("SIGINT");
      const onSigterm = () => forwardSignal("SIGTERM");
      const onAbort = () => forwardSignal("SIGTERM");

      try {
        child = spawn(binary, [...args], {
          env: options.env,
          stdio: options.stdio,
          shell: false,
        });
      } catch (err) {
        finish({
          exitCode: null,
          signal: null,
          error: err as NodeJS.ErrnoException,
        });
        return;
      }

      process.on("SIGINT", onSigint);
      process.on("SIGTERM", onSigterm);
      if (abortSignal) {
        if (abortSignal.aborted) {
          forwardSignal("SIGTERM");
        } else {
          abortSignal.addEventListener("abort", onAbort, { once: true });
        }
      }

      child.once("error", (err: NodeJS.ErrnoException) => {
        finish({ exitCode: null, signal: null, error: err });
      });

      child.once("exit", (code, signal) => {
        finish({ exitCode: code, signal });
      });
    });
}

async function readBoundedResponseText(res: Response, maxBytes: number): Promise<string> {
  if (!res.body) {
    const text = await res.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new Error(`Health response exceeded ${maxBytes}-byte limit.`);
    }
    return text;
  }
  const reader = res.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new Error(`Health response exceeded ${maxBytes}-byte limit.`);
        }
        chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
      }
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

function detectDefaultShellFromEnv(env: NodeJS.ProcessEnv): ProxyShellKind {
  const rawShell = env.SHELL?.trim();
  if (!rawShell) return "sh";
  const base = path.basename(rawShell).toLowerCase();
  if (base === "zsh") return "zsh";
  if (base === "bash") return "bash";
  if (base === "fish") return "fish";
  if (base === "pwsh" || base === "powershell" || base === "powershell.exe") return "powershell";
  return "sh";
}

/**
 * Implements `headrace wrap [options] <claude|codex> [tool-args...]`.
 *
 * Security invariants:
 * - Resolves loopback gateway URL and `0600` vault bearer token via `resolveLocalGatewayBridgeTarget`
 *   (least privilege: never loads admin tokens, never sends local vault tokens to non-loopback URLs).
 * - Injects bearer token strictly into child process `env` in memory; NEVER logs or prints token.
 * - Scrubs token from any error message before writing to stderr.
 * - Keeps stdout 100% pure for interactive/piped child CLI output (status lines go to stderr).
 */
export async function runWrapCommand(
  argv: readonly string[],
  io: CliCommandIo,
  deps?: RunWrapCommandDeps,
): Promise<number> {
  const parsed = parseWrapArgv(argv);
  if (!parsed.ok) {
    if (parsed.showHelp && !parsed.error) {
      io.stdout(WRAP_USAGE_TEXT);
      return 0;
    }
    io.stderr(parsed.error);
    if (parsed.showHelp) {
      io.stderr("Run 'headrace wrap --help' for usage.");
    }
    return 1;
  }

  const baseEnv = deps?.env ?? deps?.wrapEnv ?? process.env;
  const scrubEnvOnly = (text: string) => scrubProxySecrets(text, [baseEnv.HEADRACE_GATEWAY_TOKEN]);

  let target: ReturnType<typeof resolveLocalGatewayBridgeTarget>;
  try {
    target = resolveLocalGatewayBridgeTarget({
      gatewayUrl: parsed.flags.gateway,
      authTokenFile: parsed.flags.authTokenFile,
      headraceHome: parsed.flags.home,
      plistDir: parsed.flags.plistDir,
      env: baseEnv,
      readTokenFile: deps?.readTokenFile,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    io.stderr(scrubEnvOnly(msg));
    return 1;
  }

  const scrub = (text: string) =>
    scrubProxySecrets(text, [target.authToken, baseEnv.HEADRACE_GATEWAY_TOKEN]);

  let plan: ReturnType<typeof buildProxyChildLaunchPlan>;
  try {
    plan = buildProxyChildLaunchPlan({
      tool: parsed.tool,
      childArgs: parsed.childArgs,
      gatewayUrl: target.url,
      isLoopback: target.isLoopback,
      authToken: target.authToken,
      authTokenPath: target.authTokenPath,
      authTokenSource: target.authTokenSource,
      baseEnv,
      preset: parsed.flags.preset,
      model: parsed.flags.model,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    io.stderr(scrub(msg));
    return 1;
  }

  if (parsed.flags.dryRun) {
    const dryRunPayload = {
      dryRun: true,
      tool: plan.tool,
      binary: plan.binary,
      args: plan.args,
      gatewayUrl: plan.gatewayUrl,
      isLoopback: plan.isLoopback,
      authMode: plan.authMode,
      ...(plan.authTokenPath ? { authTokenPath: plan.authTokenPath } : {}),
      ...(plan.nestedProxyWarning ? { nestedProxyWarning: plan.nestedProxyWarning } : {}),
      env: plan.redactedEnvPreview,
      unsetKeys: plan.unsetKeys,
    };

    if (parsed.flags.json) {
      io.stdout(JSON.stringify(dryRunPayload, null, 2));
    } else {
      const lines = [
        `Dry-run wrap plan (${plan.tool}):`,
        `  Binary:      ${plan.binary}`,
        `  Args:        ${plan.args.length > 0 ? plan.args.join(" ") : "(none)"}`,
        `  Gateway:     ${plan.gatewayUrl} (${plan.isLoopback ? "loopback" : "remote"})`,
        `  Auth mode:   ${plan.authMode}`,
        ...(plan.unsetKeys.length > 0 ? [`  Unset keys:  ${plan.unsetKeys.join(", ")}`] : []),
        "  Env (redacted):",
        ...Object.entries(plan.redactedEnvPreview).map(([k, v]) => `    ${k}=${v}`),
      ];
      if (plan.nestedProxyWarning) {
        lines.push(`  Warning:     ${plan.nestedProxyWarning}`);
      }
      io.stdout(lines.join("\n"));
    }
    return 0;
  }

  let healthAccountsSuffix = "";
  if (!parsed.flags.noHealthCheck) {
    const fetchImpl = deps?.fetch ?? globalThis.fetch;
    const healthUrl = `${target.url}/health`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), HEALTH_CHECK_TIMEOUT_MS);
    const onParentAbort = () => controller.abort();
    if (io.signal) {
      if (io.signal.aborted) {
        controller.abort();
      } else {
        io.signal.addEventListener("abort", onParentAbort, { once: true });
      }
    }

    try {
      const headers: Record<string, string> = { accept: "application/json" };
      if (target.authToken) {
        headers.authorization = `Bearer ${target.authToken}`;
      }
      const res = await fetchImpl(healthUrl, {
        method: "GET",
        headers,
        redirect: "error",
        signal: controller.signal,
      });

      if (res.status === 401 || res.status === 403) {
        io.stderr(
          scrub(
            `Headrace gateway at ${target.url} rejected authentication (HTTP ${res.status}). Check your gateway token or pass '--auth-token-file <path>'.`,
          ),
        );
        return 1;
      }

      if (!res.ok) {
        io.stderr(
          scrub(
            `Headrace gateway health check failed at ${healthUrl} (HTTP ${res.status}). Run 'headrace daemon status' or pass '--no-health-check' to skip.`,
          ),
        );
        return 1;
      }

      try {
        const bodyText = await readBoundedResponseText(res, MAX_HEALTH_RESPONSE_BYTES);
        if (bodyText.trim().length > 0) {
          const parsedBody = JSON.parse(bodyText) as Record<string, unknown>;
          if (typeof parsedBody.service === "string" && parsedBody.service !== "headrace-gateway") {
            io.stderr(
              scrub(
                `Unexpected service '${parsedBody.service}' responding at ${healthUrl} (expected 'headrace-gateway'). Check --gateway or port configuration.`,
              ),
            );
            return 1;
          }
          if (typeof parsedBody.accounts === "number" && Number.isFinite(parsedBody.accounts)) {
            healthAccountsSuffix = `, ${parsedBody.accounts} accounts`;
          }
        }
      } catch {
        // Non-JSON 200 OK body or body read quirk on lightweight mock responses is acceptable.
      }
    } catch (err) {
      const rawErr =
        err instanceof Error
          ? err.name === "AbortError"
            ? `timed out after ${HEALTH_CHECK_TIMEOUT_MS}ms`
            : err.message
          : String(err);
      io.stderr(
        scrub(
          `Headrace gateway is offline or unreachable at ${target.url} (${rawErr}). Start it with 'headrace daemon start' or 'headrace serve', or pass '--no-health-check' to bypass.`,
        ),
      );
      return 1;
    } finally {
      clearTimeout(timer);
      io.signal?.removeEventListener("abort", onParentAbort);
    }
  }

  if (plan.nestedProxyWarning) {
    io.stderr(`[headrace wrap] Warning: ${plan.nestedProxyWarning}`);
  }

  io.stderr(
    scrub(
      `[headrace wrap] Proxying ${plan.binary} via ${plan.gatewayUrl} (auth: ${plan.authMode}${healthAccountsSuffix})`,
    ),
  );

  const spawnChild = deps?.spawnChild ?? deps?.spawnWrap ?? createDefaultProxySpawner(io.signal);

  const result = await spawnChild(plan.binary, plan.args, {
    env: plan.env,
    stdio: "inherit",
  });

  if (result.error) {
    if (result.error.code === "ENOENT") {
      const toolDisplay = plan.tool === "claude" ? "Claude Code" : "Codex CLI";
      io.stderr(
        scrub(
          `Could not find '${plan.binary}' on PATH (ENOENT). Install ${toolDisplay} or ensure '${plan.binary}' is on your PATH.`,
        ),
      );
      return 127;
    }
    io.stderr(scrub(`Failed to launch '${plan.binary}': ${result.error.message}`));
    return 1;
  }

  if (typeof result.exitCode === "number") {
    return result.exitCode;
  }

  if (result.signal) {
    return signalToExitCode(result.signal);
  }

  return 1;
}

/**
 * Implements `headrace env [--target all|claude|codex] [--shell sh|bash|zsh|fish|powershell]
 *   [--gateway <url>] [--auth-token-file <path>] [--preset <p>] [--model <m>]
 *   [--unset] [--json] [--home <dir>] [--plist-dir <dir>]`.
 *
 * Security invariants:
 * - NEVER emits raw bearer token values to stdout or stderr.
 * - Uses safe shell command substitution reading the `0600` vault file on loopback,
 *   and refuses local vault token references for non-loopback gateway URLs.
 * - Keeps stdout 100% eval-safe (warnings are written to stderr).
 */
export async function runEnvCommand(params: RunEnvCommandParams): Promise<number> {
  const { flags, positionals, homeOverride, io, deps } = params;
  const baseEnv = deps?.env ?? deps?.wrapEnv ?? process.env;
  const asJson = flags.json === true;
  const unset = flags.unset === true;

  if (positionals.length > 1) {
    io.stderr(
      "Usage: headrace env [--target all|claude|codex] [--shell sh|bash|zsh|fish|powershell] [--gateway <url>] [--auth-token-file <path>] [--preset <p>] [--model <m>] [--unset] [--json] [--home <dir>]",
    );
    return 1;
  }

  if (flags.target !== undefined && positionals.length === 1) {
    io.stderr("Specify target either positionally or with '--target', not both.");
    return 1;
  }

  let envTarget: ProxyEnvTarget;
  try {
    const rawTarget =
      flags.target !== undefined
        ? typeof flags.target === "string"
          ? flags.target
          : ""
        : positionals[0];
    if (flags.target !== undefined && (typeof flags.target !== "string" || !flags.target.trim())) {
      io.stderr("Flag '--target' requires one of: all, claude, codex.");
      return 1;
    }
    envTarget = normalizeProxyEnvTarget(rawTarget);
  } catch (err) {
    io.stderr(err instanceof Error ? err.message : "Invalid '--target' value.");
    return 1;
  }

  let shell: ProxyShellKind;
  try {
    if (flags.shell !== undefined) {
      if (typeof flags.shell !== "string" || !flags.shell.trim()) {
        io.stderr("Flag '--shell' requires one of: sh, bash, zsh, fish, powershell (or posix).");
        return 1;
      }
      shell = normalizeProxyShellKind(flags.shell);
    } else {
      shell = detectDefaultShellFromEnv(baseEnv);
    }
  } catch (err) {
    io.stderr(err instanceof Error ? err.message : "Invalid '--shell' value.");
    return 1;
  }

  let gatewayUrl: string | undefined;
  if (flags.gateway !== undefined) {
    if (typeof flags.gateway !== "string" || !flags.gateway.trim()) {
      io.stderr("Flag '--gateway' requires a valid URL.");
      return 1;
    }
    gatewayUrl = flags.gateway.trim();
  }

  let authTokenFile: string | undefined;
  if (flags["auth-token-file"] !== undefined) {
    if (typeof flags["auth-token-file"] !== "string" || !flags["auth-token-file"].trim()) {
      io.stderr("Flag '--auth-token-file' requires a non-empty file path.");
      return 1;
    }
    authTokenFile = flags["auth-token-file"].trim();
  }

  let preset: RoutingPreset | undefined;
  if (flags.preset !== undefined) {
    if (typeof flags.preset !== "string" || !flags.preset.trim()) {
      io.stderr(`Flag '--preset' requires one of: ${[...VALID_PROXY_ROUTING_PRESETS].join(", ")}.`);
      return 1;
    }
    const checked = validatePresetFlagValue(flags.preset);
    if (!checked.ok) {
      io.stderr(checked.error);
      return 1;
    }
    preset = checked.value;
  }

  let model: string | undefined;
  if (flags.model !== undefined) {
    if (typeof flags.model !== "string" || !flags.model.trim()) {
      io.stderr("Flag '--model' requires a non-empty model identifier.");
      return 1;
    }
    const checked = validateModelFlagValue(flags.model);
    if (!checked.ok) {
      io.stderr(checked.error);
      return 1;
    }
    model = checked.value;
  }

  const resolvedHome =
    homeOverride ??
    (typeof flags.home === "string" && flags.home.trim() ? flags.home.trim() : undefined);
  const plistDir =
    typeof flags["plist-dir"] === "string" && flags["plist-dir"].trim()
      ? flags["plist-dir"].trim()
      : undefined;

  const scrubBase = (text: string) => scrubProxySecrets(text, [baseEnv.HEADRACE_GATEWAY_TOKEN]);

  let target: ReturnType<typeof resolveLocalGatewayBridgeTarget>;
  try {
    target = resolveLocalGatewayBridgeTarget({
      gatewayUrl,
      authTokenFile: unset ? undefined : authTokenFile,
      headraceHome: resolvedHome,
      plistDir,
      env: baseEnv,
      readTokenFile: deps?.readTokenFile,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    io.stderr(scrubBase(msg));
    return 1;
  }

  const scrub = (text: string) =>
    scrubProxySecrets(text, [target.authToken, baseEnv.HEADRACE_GATEWAY_TOKEN]);

  const requireAuth = unset
    ? false
    : Boolean(target.authTokenPath || target.authTokenSource === "env" || target.authToken);

  let spec: ReturnType<typeof buildProxyEnvSpec>;
  try {
    spec = buildProxyEnvSpec({
      gatewayUrl: target.url,
      isLoopback: target.isLoopback,
      target: envTarget,
      shell,
      requireAuth: !unset && !target.isLoopback && !requireAuth ? undefined : requireAuth,
      authTokenPath: unset ? undefined : target.authTokenPath,
      authTokenSource: unset ? undefined : target.authTokenSource,
      preset,
      model,
      unset,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    io.stderr(scrub(msg));
    return 1;
  }

  if (asJson) {
    io.stdout(JSON.stringify(spec, null, 2));
    return 0;
  }

  for (const warning of spec.warnings) {
    io.stderr(`# Warning: ${scrub(warning)}`);
  }
  io.stdout(spec.script);
  return 0;
}
