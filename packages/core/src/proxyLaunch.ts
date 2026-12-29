import path from "node:path";
import { redactPotentialSecrets } from "./hiveMemory.js";
import { parseVirtualModelAlias } from "./poolOps.js";
import type { RoutingPreset } from "./types.js";

export type ProxyWrapTool = "claude" | "codex";
export type ProxyEnvTarget = "all" | "claude" | "codex";
export type ProxyShellKind = "sh" | "bash" | "zsh" | "fish" | "powershell";
export type ProxyAuthTokenSource = "flag" | "env" | "plist" | "vault";

export const VALID_PROXY_WRAP_TOOLS: ReadonlySet<ProxyWrapTool> = new Set(["claude", "codex"]);

export const VALID_PROXY_ENV_TARGETS: ReadonlySet<ProxyEnvTarget> = new Set([
  "all",
  "claude",
  "codex",
]);

export const VALID_PROXY_SHELLS: ReadonlySet<ProxyShellKind> = new Set([
  "sh",
  "bash",
  "zsh",
  "fish",
  "powershell",
]);

export const VALID_PROXY_ROUTING_PRESETS: ReadonlySet<RoutingPreset> = new Set([
  "balanced",
  "drain_first",
  "quality_first",
  "conserve_cost",
]);

export const PROXY_PLACEHOLDER_TOKEN = "headrace-local";

const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const SAFE_PROXY_MODEL_ID_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._:/@-]{0,127}$/;
const VALID_HEADER_TOKEN_REGEX = /^[\x21-\x7e]+$/;

export interface ProxyEnvSpecInput {
  gatewayUrl: string;
  isLoopback: boolean;
  target?: ProxyEnvTarget;
  shell?: ProxyShellKind | "posix";
  requireAuth?: boolean;
  authTokenPath?: string;
  authTokenSource?: ProxyAuthTokenSource;
  preset?: RoutingPreset;
  model?: string;
  unset?: boolean;
}

export interface ProxyEnvSpec {
  gatewayUrl: string;
  openaiBaseUrl: string;
  anthropicBaseUrl: string;
  isLoopback: boolean;
  target: ProxyEnvTarget;
  shell: ProxyShellKind;
  requireAuth: boolean;
  authTokenPath?: string;
  authTokenSource?: ProxyAuthTokenSource;
  unset: boolean;
  exportsRedacted: Record<string, string>;
  unsetVars: string[];
  script: string;
  warnings: string[];
}

export interface BuildProxyChildLaunchPlanParams {
  tool: ProxyWrapTool;
  childArgs: readonly string[];
  gatewayUrl: string;
  isLoopback: boolean;
  authToken?: string;
  authTokenPath?: string;
  authTokenSource?: ProxyAuthTokenSource;
  baseEnv?: NodeJS.ProcessEnv;
  preset?: RoutingPreset;
  model?: string;
  binaryOverride?: string;
}

export interface ProxyChildLaunchPlan {
  tool: ProxyWrapTool;
  binary: string;
  args: string[];
  gatewayUrl: string;
  isLoopback: boolean;
  authMode: "vault_file" | "env_token" | "open_loopback";
  authTokenPath?: string;
  nestedProxyWarning?: string;
  env: NodeJS.ProcessEnv;
  redactedEnvPreview: Record<string, string>;
  unsetKeys: string[];
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function assertNoControlChars(value: string, label: string): string {
  if (hasControlChars(value)) {
    throw new Error(`Invalid ${label}: control characters are not allowed.`);
  }
  return value;
}

function escapePosixSingleQuoted(value: string): string {
  assertNoControlChars(value, "shell value");
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function escapeFishSingleQuoted(value: string): string {
  assertNoControlChars(value, "shell value");
  return `'${value.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
}

function escapePowerShellSingleQuoted(value: string): string {
  assertNoControlChars(value, "shell value");
  return `'${value.replace(/'/g, "''")}'`;
}

/**
 * Heuristic defense-in-depth check identifying local Headrace vault token paths
 * so pure core helpers never reference local vault files for non-loopback gateways.
 */
export function isLikelyLocalVaultTokenPath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, "/").toLowerCase();
  if (normalized.includes("/.headrace/vault/")) {
    return true;
  }
  return /(?:^|\/)vault\/gateway[^/]*\.token$/.test(normalized);
}

/**
 * Scrubs any explicit proxy bearer tokens and common secret patterns from error
 * messages or diagnostic text before printing to stderr/stdout.
 */
export function scrubProxySecrets(text: string, secrets: readonly (string | undefined)[]): string {
  let clean = text;
  for (const secret of secrets) {
    if (typeof secret === "string" && secret.trim().length >= 4) {
      clean = clean.split(secret.trim()).join("[REDACTED]");
    }
  }
  return redactPotentialSecrets(clean);
}

/**
 * Normalizes a `headrace wrap` target CLI name (`claude` / `claude-code` -> `claude`, `codex` -> `codex`).
 */
export function normalizeProxyWrapTool(raw: string): ProxyWrapTool {
  const normalized = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (normalized === "claude" || normalized === "claude-code") {
    return "claude";
  }
  if (normalized === "codex") {
    return "codex";
  }
  throw new Error(`Unsupported wrap target '${raw}'. Supported targets: claude, codex.`);
}

/**
 * Normalizes a `headrace env` target (`all`, `claude`, `codex`).
 */
export function normalizeProxyEnvTarget(raw: string | undefined): ProxyEnvTarget {
  if (raw === undefined || raw.trim() === "") {
    return "all";
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized === "all") return "all";
  if (normalized === "claude" || normalized === "claude-code") return "claude";
  if (normalized === "codex") return "codex";
  throw new Error(
    `Unsupported env target '${raw}'. Supported targets: ${[...VALID_PROXY_ENV_TARGETS].join(", ")}.`,
  );
}

/**
 * Normalizes shell syntax selector (`sh`, `bash`, `zsh`, `fish`, `powershell`, plus `posix` -> `sh`).
 */
export function normalizeProxyShellKind(raw: string | undefined): ProxyShellKind {
  if (raw === undefined || raw.trim() === "") {
    return "sh";
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized === "posix") return "sh";
  if (normalized === "pwsh") return "powershell";
  if (VALID_PROXY_SHELLS.has(normalized as ProxyShellKind)) {
    return normalized as ProxyShellKind;
  }
  throw new Error(
    `Unsupported shell '${raw}'. Supported shells: ${[...VALID_PROXY_SHELLS].join(", ")} (or 'posix').`,
  );
}

/**
 * Strictly validates a Headrace gateway URL for proxy launching and shell exports.
 * Rejects embedded credentials, query/hash components, control characters, and
 * non-HTTPS non-loopback endpoints.
 */
export function isProxyLoopbackUrl(
  rawUrl: string,
): { ok: true; originUrl: string; isLoopback: boolean } | { ok: false; error: string } {
  const trimmed = typeof rawUrl === "string" ? rawUrl.trim() : "";
  if (!trimmed) {
    return { ok: false, error: "Gateway URL must not be empty." };
  }
  if (hasControlChars(trimmed)) {
    return { ok: false, error: "Gateway URL must not contain control characters." };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: `Invalid gateway URL '${trimmed}'.` };
  }

  if (parsed.username || parsed.password) {
    return { ok: false, error: "Gateway URL must not embed credentials." };
  }

  if (parsed.search || parsed.hash) {
    return { ok: false, error: "Gateway URL must not contain query parameters or fragments." };
  }

  const hostname = parsed.hostname.toLowerCase();
  const isLoopback = LOOPBACK_HOSTNAMES.has(hostname);

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return {
      ok: false,
      error: `Refusing unsupported gateway URL protocol '${parsed.protocol}'. Use 'http:' (loopback) or 'https:'.`,
    };
  }

  if (parsed.protocol === "http:" && !isLoopback) {
    return {
      ok: false,
      error: `Refusing insecure 'http:' gateway URL for non-loopback host '${parsed.hostname}'. Use 'https:' or a loopback address.`,
    };
  }

  const cleanPath = parsed.pathname.replace(/\/+$/, "");
  const originUrl = `${parsed.origin}${cleanPath}`;
  return { ok: true, originUrl, isLoopback };
}

function resolveValidatedEffectiveModel(
  preset: RoutingPreset | undefined,
  model: string | undefined,
): { effectiveModel?: string; validatedPreset?: RoutingPreset; validatedModel?: string } {
  let validatedPreset: RoutingPreset | undefined;
  if (preset !== undefined) {
    const trimmedPreset = typeof preset === "string" ? preset.trim() : "";
    if (!VALID_PROXY_ROUTING_PRESETS.has(trimmedPreset as RoutingPreset)) {
      throw new Error(
        `Invalid routing preset '${String(preset)}'. Expected one of: ${[...VALID_PROXY_ROUTING_PRESETS].join(", ")}.`,
      );
    }
    validatedPreset = trimmedPreset as RoutingPreset;
  }

  let validatedModel: string | undefined;
  if (model !== undefined) {
    const trimmedModel = typeof model === "string" ? model.trim() : "";
    if (
      !trimmedModel ||
      hasControlChars(trimmedModel) ||
      !SAFE_PROXY_MODEL_ID_REGEX.test(trimmedModel)
    ) {
      throw new Error(`Invalid model identifier '${String(model)}'.`);
    }
    if (trimmedModel.startsWith("headrace/")) {
      parseVirtualModelAlias(trimmedModel);
    }
    validatedModel = trimmedModel;
  }

  return {
    validatedPreset,
    validatedModel,
    effectiveModel: validatedModel ?? (validatedPreset ? `headrace/${validatedPreset}` : undefined),
  };
}

function formatShellSetLiteral(shell: ProxyShellKind, key: string, value: string): string {
  switch (shell) {
    case "fish":
      return `set -gx ${key} ${escapeFishSingleQuoted(value)}`;
    case "powershell":
      return `$env:${key} = ${escapePowerShellSingleQuoted(value)}`;
    case "sh":
    case "bash":
    case "zsh":
      return `export ${key}=${escapePosixSingleQuoted(value)}`;
  }
}

function formatShellSetTokenFromFile(shell: ProxyShellKind, key: string, filePath: string): string {
  assertNoControlChars(filePath, "authTokenPath");
  switch (shell) {
    case "fish":
      return `set -gx ${key} (string trim -- (cat ${escapeFishSingleQuoted(filePath)}))`;
    case "powershell":
      return `$env:${key} = (Get-Content -Raw ${escapePowerShellSingleQuoted(filePath)}).Trim()`;
    case "sh":
    case "bash":
    case "zsh":
      return `export ${key}="$(tr -d '\\r\\n' < ${escapePosixSingleQuoted(filePath)})"`;
  }
}

function formatShellSetTokenFromEnv(shell: ProxyShellKind, key: string): string {
  switch (shell) {
    case "fish":
      return `set -gx ${key} "$HEADRACE_GATEWAY_TOKEN"`;
    case "powershell":
      return `$env:${key} = $env:HEADRACE_GATEWAY_TOKEN`;
    case "sh":
    case "bash":
    case "zsh":
      return `export ${key}="\${HEADRACE_GATEWAY_TOKEN}"`;
  }
}

function formatShellUnset(shell: ProxyShellKind, key: string): string {
  switch (shell) {
    case "fish":
      return `set -e ${key}`;
    case "powershell":
      return `Remove-Item Env:${key} -ErrorAction SilentlyContinue`;
    case "sh":
    case "bash":
    case "zsh":
      return `unset ${key}`;
  }
}

/**
 * Pure, secret-free shell environment specification builder for `headrace env`.
 *
 * Security invariants:
 * - NEVER reads or embeds raw token values into `script` or `exportsRedacted`.
 * - Refuses emitting local Headrace vault token references for non-loopback gateway URLs.
 * - Always unsets ambient `ANTHROPIC_API_KEY` for `claude` and `all` targets so Claude Code
 *   never sends conflicting `x-api-key` + `Authorization: Bearer` headers (`401` fail-closed).
 */
export function buildProxyEnvSpec(input: ProxyEnvSpecInput): ProxyEnvSpec {
  const checkedUrl = isProxyLoopbackUrl(input.gatewayUrl);
  if (!checkedUrl.ok) {
    throw new Error(checkedUrl.error);
  }

  const gatewayUrl = checkedUrl.originUrl;
  const openaiBaseUrl = `${gatewayUrl}/v1`;
  const anthropicBaseUrl = gatewayUrl;
  const isLoopback = checkedUrl.isLoopback && input.isLoopback;
  const target = normalizeProxyEnvTarget(input.target);
  const shell = normalizeProxyShellKind(input.shell);
  const unset = input.unset === true;
  const warnings: string[] = [];

  const { effectiveModel, validatedModel, validatedPreset } = resolveValidatedEffectiveModel(
    input.preset,
    input.model,
  );
  if (validatedModel && validatedPreset) {
    warnings.push(
      `Both '--model' and '--preset' were supplied; using explicit model '${validatedModel}'.`,
    );
  }

  if (unset) {
    const unsetVars: string[] = [];
    if (target === "all" || target === "claude") {
      unsetVars.push("ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN");
      if (effectiveModel) {
        unsetVars.push("ANTHROPIC_MODEL");
      }
    }
    if (target === "all" || target === "codex") {
      unsetVars.push("OPENAI_BASE_URL", "OPENAI_API_KEY", "CODEX_API_KEY");
    }
    unsetVars.push("HEADRACE_GATEWAY_URL", "HEADRACE_PROXY_ACTIVE");

    const script = unsetVars.map((key) => formatShellUnset(shell, key)).join("\n");
    return {
      gatewayUrl,
      openaiBaseUrl,
      anthropicBaseUrl,
      isLoopback,
      target,
      shell,
      requireAuth: false,
      unset: true,
      exportsRedacted: {},
      unsetVars,
      script,
      warnings,
    };
  }

  const rawTokenPath =
    typeof input.authTokenPath === "string" && input.authTokenPath.trim().length > 0
      ? assertNoControlChars(input.authTokenPath.trim(), "authTokenPath")
      : undefined;

  if (!isLoopback) {
    if (input.authTokenSource === "vault" || input.authTokenSource === "plist") {
      throw new Error(
        "Refusing to emit local Headrace vault auth token reference for a non-loopback gateway URL.",
      );
    }
    if (rawTokenPath) {
      if (isLikelyLocalVaultTokenPath(rawTokenPath) || input.authTokenSource !== "flag") {
        throw new Error(
          "Refusing to emit local Headrace vault auth token reference for a non-loopback gateway URL.",
        );
      }
    }
  }

  type TokenEmitMode =
    | { kind: "file"; filePath: string; redacted: string }
    | { kind: "env"; redacted: string }
    | { kind: "placeholder"; redacted: string };

  let requireAuth: boolean;
  let tokenMode: TokenEmitMode;

  if (rawTokenPath && input.requireAuth !== false) {
    const fileLabel = path.basename(rawTokenPath) || "gateway-auth.token";
    requireAuth = true;
    tokenMode = {
      kind: "file",
      filePath: rawTokenPath,
      redacted: `<from ${fileLabel}>`,
    };
  } else if (input.authTokenSource === "env" && input.requireAuth !== false) {
    requireAuth = true;
    tokenMode = {
      kind: "env",
      redacted: "<from env:HEADRACE_GATEWAY_TOKEN>",
    };
  } else if (input.requireAuth === true || (!isLoopback && input.requireAuth !== false)) {
    requireAuth = true;
    tokenMode = {
      kind: "env",
      redacted: "<from env:HEADRACE_GATEWAY_TOKEN>",
    };
    warnings.push(
      isLoopback
        ? "Gateway authentication is required, but no token file was found; export HEADRACE_GATEWAY_TOKEN before running."
        : "Non-loopback gateway URL: local vault tokens are not auto-loaded; export HEADRACE_GATEWAY_TOKEN or pass a dedicated non-vault --auth-token-file.",
    );
  } else {
    requireAuth = false;
    tokenMode = {
      kind: "placeholder",
      redacted: PROXY_PLACEHOLDER_TOKEN,
    };
  }

  const lines: string[] = [];
  const exportsRedacted: Record<string, string> = {};
  const unsetVars: string[] = [];

  const emitTokenVar = (key: string): void => {
    exportsRedacted[key] = tokenMode.redacted;
    if (tokenMode.kind === "file") {
      lines.push(formatShellSetTokenFromFile(shell, key, tokenMode.filePath));
    } else if (tokenMode.kind === "env") {
      lines.push(formatShellSetTokenFromEnv(shell, key));
    } else {
      lines.push(formatShellSetLiteral(shell, key, PROXY_PLACEHOLDER_TOKEN));
    }
  };

  const emitLiteralVar = (key: string, value: string): void => {
    exportsRedacted[key] = value;
    lines.push(formatShellSetLiteral(shell, key, value));
  };

  if (target === "all" || target === "claude") {
    unsetVars.push("ANTHROPIC_API_KEY");
    lines.push(formatShellUnset(shell, "ANTHROPIC_API_KEY"));
    emitLiteralVar("ANTHROPIC_BASE_URL", anthropicBaseUrl);
    emitTokenVar("ANTHROPIC_AUTH_TOKEN");
    if (effectiveModel) {
      emitLiteralVar("ANTHROPIC_MODEL", effectiveModel);
    }
  }

  if (target === "all" || target === "codex") {
    emitLiteralVar("OPENAI_BASE_URL", openaiBaseUrl);
    emitTokenVar("OPENAI_API_KEY");
    emitTokenVar("CODEX_API_KEY");
  }

  emitLiteralVar("HEADRACE_GATEWAY_URL", gatewayUrl);
  emitLiteralVar("HEADRACE_PROXY_ACTIVE", "1");

  return {
    gatewayUrl,
    openaiBaseUrl,
    anthropicBaseUrl,
    isLoopback,
    target,
    shell,
    requireAuth,
    ...(rawTokenPath ? { authTokenPath: rawTokenPath } : {}),
    ...(input.authTokenSource ? { authTokenSource: input.authTokenSource } : {}),
    unset: false,
    exportsRedacted,
    unsetVars,
    script: lines.join("\n"),
    warnings,
  };
}

/**
 * Convenience formatter returning the ready-to-eval shell export/unset script for
 * `zsh`, `bash`, `sh`/`posix`, `fish`, or `powershell` with strict shell quoting
 * and zero raw bearer tokens.
 */
export function formatProxyEnvExports(input: ProxyEnvSpecInput): string {
  return buildProxyEnvSpec(input).script;
}

function hasExplicitModelFlag(args: readonly string[]): boolean {
  for (const arg of args) {
    if (arg === "--") break;
    if (arg === "-m" || arg === "--model" || arg.startsWith("--model=")) {
      return true;
    }
    if (arg.startsWith("-m") && arg.length > 2 && !arg.startsWith("--")) {
      return true;
    }
  }
  return false;
}

function deleteCaseInsensitiveEnvKey(env: NodeJS.ProcessEnv, targetKey: string): void {
  const lower = targetKey.toLowerCase();
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === lower) {
      delete env[key];
    }
  }
}

/**
 * Builds the child-process launch environment and argument vector for
 * `headrace wrap claude|codex [args...]`.
 *
 * Security & operational invariants:
 * - Injects the resolved gateway Bearer token strictly into `plan.env` (never into
 *   `plan.redactedEnvPreview`).
 * - Explicitly deletes ambient `ANTHROPIC_API_KEY` for `claude` so dual-header
 *   disagreement never causes fail-closed `401` rejections.
 * - Refuses local vault tokens when targeting a non-loopback gateway URL.
 * - Flags nested `HEADRACE_PROXY_ACTIVE=1` invocations cleanly while downstream
 *   Headrace CLI adapters isolate subprocess envs via `buildScrubbedCliEnv()`.
 */
export function buildProxyChildLaunchPlan(
  params: BuildProxyChildLaunchPlanParams,
): ProxyChildLaunchPlan {
  const tool = normalizeProxyWrapTool(params.tool);
  const checkedUrl = isProxyLoopbackUrl(params.gatewayUrl);
  if (!checkedUrl.ok) {
    throw new Error(checkedUrl.error);
  }

  const gatewayUrl = checkedUrl.originUrl;
  const isLoopback = checkedUrl.isLoopback && params.isLoopback;

  const rawTokenPath =
    typeof params.authTokenPath === "string" && params.authTokenPath.trim().length > 0
      ? assertNoControlChars(params.authTokenPath.trim(), "authTokenPath")
      : undefined;

  if (!isLoopback) {
    if (params.authTokenSource === "vault" || params.authTokenSource === "plist") {
      throw new Error(
        "Refusing to inject local Headrace vault auth token for a non-loopback gateway URL.",
      );
    }
    if (
      rawTokenPath &&
      (isLikelyLocalVaultTokenPath(rawTokenPath) || params.authTokenSource !== "flag")
    ) {
      throw new Error(
        "Refusing to inject local Headrace vault auth token for a non-loopback gateway URL.",
      );
    }
  }

  let validatedAuthToken: string | undefined;
  if (params.authToken !== undefined) {
    const trimmed = params.authToken.trim();
    if (trimmed.length > 0) {
      if (!VALID_HEADER_TOKEN_REGEX.test(trimmed)) {
        throw new Error("Gateway auth token contains invalid HTTP header characters.");
      }
      validatedAuthToken = trimmed;
    }
  }

  const { effectiveModel } = resolveValidatedEffectiveModel(params.preset, params.model);

  let binary: string = tool;
  if (params.binaryOverride !== undefined) {
    const trimmedBin = params.binaryOverride.trim();
    if (!trimmedBin || hasControlChars(trimmedBin)) {
      throw new Error("Invalid binary override.");
    }
    binary = trimmedBin;
  }

  let authMode: ProxyChildLaunchPlan["authMode"];
  let resolvedToken: string;
  let redactedTokenDisplay: string;

  if (validatedAuthToken) {
    const fileBased =
      rawTokenPath !== undefined ||
      params.authTokenSource === "vault" ||
      params.authTokenSource === "plist" ||
      params.authTokenSource === "flag";
    authMode = fileBased ? "vault_file" : "env_token";
    resolvedToken = validatedAuthToken;
    if (rawTokenPath) {
      const src = params.authTokenSource ?? "vault";
      redactedTokenDisplay = `<redacted:${src}/${path.basename(rawTokenPath)}>`;
    } else if (params.authTokenSource === "env") {
      redactedTokenDisplay = "<redacted:env>";
    } else {
      redactedTokenDisplay = "<redacted:token>";
    }
  } else {
    authMode = "open_loopback";
    resolvedToken = PROXY_PLACEHOLDER_TOKEN;
    redactedTokenDisplay = PROXY_PLACEHOLDER_TOKEN;
  }

  const sourceEnv = params.baseEnv ?? process.env;
  const env: NodeJS.ProcessEnv = { ...sourceEnv };
  const activeFlag = sourceEnv.HEADRACE_PROXY_ACTIVE?.trim().toLowerCase();
  const nestedProxyWarning =
    activeFlag === "1" || activeFlag === "true"
      ? "HEADRACE_PROXY_ACTIVE=1 is already set in the parent environment (nested proxy wrap). Downstream Headrace CLI adapters isolate child env via buildScrubbedCliEnv(), preventing loopback recursion, but exiting the outer proxy shell is recommended."
      : undefined;

  const args = [...params.childArgs];
  const unsetKeys: string[] = [];
  const redactedEnvPreview: Record<string, string> = {};

  if (tool === "claude") {
    deleteCaseInsensitiveEnvKey(env, "ANTHROPIC_API_KEY");
    unsetKeys.push("ANTHROPIC_API_KEY");
    env.ANTHROPIC_BASE_URL = gatewayUrl;
    env.ANTHROPIC_AUTH_TOKEN = resolvedToken;
    redactedEnvPreview.ANTHROPIC_BASE_URL = gatewayUrl;
    redactedEnvPreview.ANTHROPIC_AUTH_TOKEN = redactedTokenDisplay;
    if (effectiveModel) {
      env.ANTHROPIC_MODEL = effectiveModel;
      redactedEnvPreview.ANTHROPIC_MODEL = effectiveModel;
    }
  } else {
    const openaiBaseUrl = `${gatewayUrl}/v1`;
    env.OPENAI_BASE_URL = openaiBaseUrl;
    env.OPENAI_API_KEY = resolvedToken;
    env.CODEX_API_KEY = resolvedToken;
    redactedEnvPreview.OPENAI_BASE_URL = openaiBaseUrl;
    redactedEnvPreview.OPENAI_API_KEY = redactedTokenDisplay;
    redactedEnvPreview.CODEX_API_KEY = redactedTokenDisplay;
    if (effectiveModel && !hasExplicitModelFlag(args)) {
      args.unshift("-m", effectiveModel);
    }
  }

  env.HEADRACE_GATEWAY_URL = gatewayUrl;
  env.HEADRACE_PROXY_ACTIVE = "1";
  redactedEnvPreview.HEADRACE_GATEWAY_URL = gatewayUrl;
  redactedEnvPreview.HEADRACE_PROXY_ACTIVE = "1";

  return {
    tool,
    binary,
    args,
    gatewayUrl,
    isLoopback,
    authMode,
    ...(rawTokenPath ? { authTokenPath: rawTokenPath } : {}),
    ...(nestedProxyWarning ? { nestedProxyWarning } : {}),
    env,
    redactedEnvPreview,
    unsetKeys,
  };
}
