import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { assertSafePoolId, getQuotaWindowDurationMs, normalizePoolId } from "./quotaWindow.js";
import type {
  AccountRecord,
  QuotaSnapshot,
  QuotaWindow,
  QuotaWindowKind,
  RoutingPreset,
  TaskClass,
} from "./types.js";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const MAX_DURATION_MS = 365 * DAY_MS;

const SAFE_ACCOUNT_ID_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/;
const UNSAFE_ACCOUNT_IDS = new Set(["__proto__", "constructor", "prototype"]);
const SAFE_PLAN_GROUP_REGEX = /^[a-z0-9][a-z0-9._:-]{0,63}$/i;
const SAFE_ENV_VAR_REGEX = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const BLOCKED_API_KEY_ENV_PREFIXES = ["HEADRACE_", "AWS_"];
const BLOCKED_API_KEY_ENV_NAMES = new Set([
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "GITLAB_TOKEN",
  "NPM_TOKEN",
  "NODE_AUTH_TOKEN",
  "SSH_AUTH_SOCK",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "DATABASE_URL",
  "STRIPE_SECRET_KEY",
  "VERCEL_TOKEN",
  "CLOUDFLARE_API_TOKEN",
  "FLY_API_TOKEN",
  "TWILIO_AUTH_TOKEN",
  "SENDGRID_API_KEY",
  "SLACK_BOT_TOKEN",
  "DISCORD_TOKEN",
]);

/**
 * Validates an environment variable name for `apiKeyEnvVar`, blocking malformed
 * identifiers and sensitive non-provider host environment variables.
 */
export function assertSafeApiKeyEnvVarName(raw: string): string {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed || !SAFE_ENV_VAR_REGEX.test(trimmed)) {
    throw new Error(
      "API key environment variable name must match ^[A-Za-z_][A-Za-z0-9_]*$ (never pass a raw API key).",
    );
  }
  const upper = trimmed.toUpperCase();
  if (
    BLOCKED_API_KEY_ENV_NAMES.has(upper) ||
    BLOCKED_API_KEY_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix))
  ) {
    throw new Error(
      `Refusing sensitive host environment variable '${trimmed}' as a provider apiKeyEnvVar.`,
    );
  }
  return trimmed;
}

export const VALID_QUOTA_WINDOW_KINDS: ReadonlySet<QuotaWindowKind> = new Set([
  "burst_5h",
  "daily",
  "weekly",
  "monthly",
  "credits",
]);

const VALID_PRESETS: ReadonlySet<RoutingPreset> = new Set([
  "balanced",
  "drain_first",
  "quality_first",
  "conserve_cost",
]);

const VALID_TASK_CLASSES: ReadonlySet<TaskClass> = new Set([
  "architecture_planning",
  "backend_implementation",
  "frontend_ui_design",
  "bug_triage_debugging",
  "adversarial_code_review",
  "browser_e2e_qa",
  "mobile_qa",
  "multimodal_creative_review",
  "copy_and_scriptwriting",
  "quant_math_modeling",
  "fast_indexing_grep",
]);

/**
 * Virtual routing model identifiers exposed by `/v1/models` and accepted by
 * `/v1/chat/completions`, `/v1/messages`, and `headrace ask`.
 */
export const HEADRACE_VIRTUAL_MODELS: readonly string[] = [
  "auto",
  "headrace/balanced",
  "headrace/drain_first",
  "headrace/quality_first",
  "headrace/conserve_cost",
];

export interface ParsedVirtualModel {
  isVirtual: boolean;
  concreteModel?: string;
  preset?: RoutingPreset;
  taskClass?: TaskClass;
}

/**
 * Validates an account identifier for safe use in pool state, vault directories,
 * lock keys, and REST URLs.
 */
export function assertSafeAccountId(raw: string): string {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (
    !trimmed ||
    trimmed === "." ||
    trimmed === ".." ||
    UNSAFE_ACCOUNT_IDS.has(trimmed) ||
    !SAFE_ACCOUNT_ID_REGEX.test(trimmed)
  ) {
    throw new Error(
      "Account ID must start with an alphanumeric character, be 1-80 chars matching [a-zA-Z0-9._-], and not be a reserved prototype key.",
    );
  }
  return trimmed;
}

/**
 * Validates an opaque non-PII subscription `planGroup` identifier (e.g. `anthropic:sub-a1b2c3d4e5f6`).
 */
export function assertSafePlanGroup(raw: string): string {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (
    !trimmed ||
    UNSAFE_ACCOUNT_IDS.has(trimmed.toLowerCase()) ||
    !SAFE_PLAN_GROUP_REGEX.test(trimmed)
  ) {
    throw new Error(
      "Plan group must be 1-64 chars matching /^[a-z0-9][a-z0-9._:-]{0,63}$/i and not a reserved prototype key.",
    );
  }
  return trimmed;
}

/**
 * Normalizes an optional `planGroup` value, returning `undefined` when absent or invalid.
 */
export function normalizePlanGroup(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (
    !trimmed ||
    UNSAFE_ACCOUNT_IDS.has(trimmed.toLowerCase()) ||
    !SAFE_PLAN_GROUP_REGEX.test(trimmed)
  ) {
    return undefined;
  }
  return trimmed;
}

/**
 * Parses standard OpenAI/Anthropic `model` strings, recognizing Headrace virtual
 * routing aliases (`auto`, `headrace/auto`, `headrace/<preset>`, `headrace/<taskClass>`,
 * `headrace/<preset>/<taskClass>`). Fails closed on malformed `headrace/...` aliases
 * so typos are never silently dispatched as unknown provider models.
 */
export function parseVirtualModelAlias(rawModel: string | undefined): ParsedVirtualModel {
  if (rawModel === undefined) {
    return { isVirtual: true };
  }
  const trimmed = rawModel.trim();
  if (!trimmed || trimmed === "auto" || trimmed === "headrace/auto") {
    return { isVirtual: true };
  }
  if (!trimmed.startsWith("headrace/")) {
    return { isVirtual: false, concreteModel: trimmed };
  }

  const parts = trimmed.slice("headrace/".length).split("/");
  if (parts.length === 1) {
    const seg = parts[0] ?? "";
    if (VALID_PRESETS.has(seg as RoutingPreset)) {
      return { isVirtual: true, preset: seg as RoutingPreset };
    }
    if (VALID_TASK_CLASSES.has(seg as TaskClass)) {
      return { isVirtual: true, taskClass: seg as TaskClass };
    }
    throw new Error(
      `Unknown Headrace virtual model '${trimmed}'. Use 'auto', 'headrace/<preset>' (${[...VALID_PRESETS].join(", ")}), 'headrace/<taskClass>', or 'headrace/<preset>/<taskClass>'.`,
    );
  }

  if (parts.length === 2) {
    const [segPreset, segClass] = parts;
    if (
      VALID_PRESETS.has(segPreset as RoutingPreset) &&
      VALID_TASK_CLASSES.has(segClass as TaskClass)
    ) {
      return {
        isVirtual: true,
        preset: segPreset as RoutingPreset,
        taskClass: segClass as TaskClass,
      };
    }
  }

  throw new Error(
    `Invalid Headrace virtual model '${trimmed}'. Expected 'headrace/<preset>', 'headrace/<taskClass>', or 'headrace/<preset>/<taskClass>'.`,
  );
}

/**
 * Parses compact human countdown strings such as `30m`, `4h`, `2d18h`, `3d`, `1w`,
 * or `2d 6h 30m` into milliseconds (bounded to 1 minute .. 365 days).
 */
export function parseDurationToMs(raw: string): number {
  const trimmed = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (!trimmed || trimmed.length > 48) {
    throw new Error(
      `Invalid duration '${String(raw)}': expected e.g. '30m', '4h', '2d18h', '3d', or '1w'.`,
    );
  }

  if (!/^(?:\d+[wdhm]\s*)+$/.test(trimmed)) {
    throw new Error(
      `Invalid duration '${raw}': expected combinations of w/d/h/m such as '4h30m' or '2d18h'.`,
    );
  }
  const tokens = trimmed.match(/\d+[wdhm]/g) ?? [];

  const seen = new Set<string>();
  let totalMs = 0;
  for (const tok of tokens) {
    const unit = tok.slice(-1);
    if (seen.has(unit)) {
      throw new Error(`Invalid duration '${raw}': duplicate unit '${unit}'.`);
    }
    seen.add(unit);
    const amount = Number(tok.slice(0, -1));
    if (!Number.isSafeInteger(amount) || amount < 0 || amount > 1_000_000) {
      throw new Error(`Invalid duration '${raw}': out-of-range value.`);
    }
    const mult =
      unit === "w" ? 7 * DAY_MS : unit === "d" ? DAY_MS : unit === "h" ? HOUR_MS : MINUTE_MS;
    totalMs += amount * mult;
  }

  if (!Number.isFinite(totalMs) || totalMs < MINUTE_MS || totalMs > MAX_DURATION_MS) {
    throw new Error(`Duration '${raw}' must be between 1 minute (1m) and 365 days (365d).`);
  }
  return totalMs;
}

const BLOCKED_CONFIG_DIR_ROOTS = new Set([
  "/",
  "/etc",
  "/bin",
  "/sbin",
  "/usr",
  "/System",
  "/Library",
  "/private/etc",
  "/dev",
  "/proc",
  "/sys",
]);

function normalizePathForBlockedCheck(candidate: string): string {
  const clean = path.resolve(candidate);
  return process.platform === "darwin" || process.platform === "win32"
    ? clean.toLowerCase()
    : clean;
}

function assertNotBlockedSystemConfigPath(resolvedPath: string): void {
  const normCandidate = normalizePathForBlockedCheck(resolvedPath);
  const parsedRoot = normalizePathForBlockedCheck(path.parse(resolvedPath).root);
  if (normCandidate === "/" || normCandidate === parsedRoot) {
    throw new Error(`Refusing protected system path as configDir: '${resolvedPath}'.`);
  }
  for (const root of BLOCKED_CONFIG_DIR_ROOTS) {
    if (root === "/") continue;
    const normRoot = normalizePathForBlockedCheck(root);
    if (normCandidate === normRoot || normCandidate.startsWith(`${normRoot}${path.sep}`)) {
      throw new Error(`Refusing protected system path as configDir: '${resolvedPath}'.`);
    }
  }
}

/**
 * Validates a local CLI profile directory (such as `~/.claude-account2` or `~/.codex`),
 * expanding a leading `~/`, requiring an absolute path, and blocking traversal segments,
 * control characters, symlinks, and protected system subtrees (including after realpath resolution).
 */
export function assertSafeConfigDir(raw: string, homeDir = os.homedir()): string {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed || trimmed.length > 512) {
    throw new Error("Config directory path must be a non-empty string (<= 512 chars).");
  }
  // biome-ignore lint/suspicious/noControlCharactersInRegex: reject ASCII control characters in config paths
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new Error("Config directory path must not contain control characters.");
  }
  const rawSegments = trimmed.split(/[\\/]+/);
  if (rawSegments.includes("..")) {
    throw new Error(`Refusing config directory with parent traversal ('..'): '${trimmed}'.`);
  }
  const expanded =
    trimmed === "~"
      ? homeDir
      : trimmed.startsWith("~/") || trimmed.startsWith("~\\")
        ? path.join(homeDir, trimmed.slice(2))
        : trimmed;
  if (!path.isAbsolute(expanded)) {
    throw new Error(`Config directory must be an absolute path or start with '~/': '${trimmed}'.`);
  }
  const resolved = path.resolve(expanded);
  assertNotBlockedSystemConfigPath(resolved);

  // Reject symlinks directly at target and re-validate resolved realpath (even through existing ancestors).
  let targetExists = false;
  try {
    const st = fs.lstatSync(resolved);
    targetExists = true;
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing symlink as configDir: '${resolved}'.`);
    }
    const realTarget = fs.realpathSync(resolved);
    assertNotBlockedSystemConfigPath(realTarget);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== "ENOENT") {
      throw err;
    }
  }

  if (!targetExists) {
    // Walk up to the nearest existing ancestor and verify its realpath + remaining tail cannot land in a blocked root.
    let ancestor = path.dirname(resolved);
    while (true) {
      try {
        const realAncestor = fs.realpathSync(ancestor);
        const rel = path.relative(ancestor, resolved);
        const effectiveReal = path.resolve(realAncestor, rel);
        assertNotBlockedSystemConfigPath(effectiveReal);
        break;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code !== "ENOENT") {
          throw err;
        }
        const parent = path.dirname(ancestor);
        if (parent === ancestor) break;
        ancestor = parent;
      }
    }
  }

  return resolved;
}

export interface QuotaWindowUpdateInput {
  kind: QuotaWindowKind;
  /** Optional quota pool identifier (e.g. `"gemini"` or `"3p"`). Defaults to account-wide when omitted. */
  poolId?: string;
  /** Remaining fraction in [0, 1]. Mutually exclusive with `remainingPercent`. */
  remainingFraction?: number;
  /** Remaining percentage in [0, 100]. Mutually exclusive with `remainingFraction`. */
  remainingPercent?: number;
  /** Relative countdown string (e.g. "3d", "4h30m"). Mutually exclusive with `resetsAt`. */
  resetsIn?: string;
  /** Explicit ISO-8601 reset timestamp. Mutually exclusive with `resetsIn`. */
  resetsAt?: string;
  /** Optional window total duration in ms; defaults to the standard duration for `kind`. */
  windowDurationMs?: number;
  remainingUnits?: number;
  totalUnits?: number;
}

/**
 * Pure helper that validates and upserts a quota window on an AccountRecord's
 * QuotaSnapshot so manual/billing-page quota updates immediately drive
 * reset-window urgency and burn trajectory routing.
 */
export function upsertAccountQuotaWindow(
  account: AccountRecord,
  input: QuotaWindowUpdateInput,
  nowMs = Date.now(),
): QuotaSnapshot {
  if (!VALID_QUOTA_WINDOW_KINDS.has(input.kind)) {
    throw new Error(
      `Invalid quota window kind '${String(input.kind)}'. Allowed: ${[...VALID_QUOTA_WINDOW_KINDS].join(", ")}.`,
    );
  }

  const normalizedPoolId = input.poolId !== undefined ? assertSafePoolId(input.poolId) : undefined;

  if (input.remainingFraction !== undefined && input.remainingPercent !== undefined) {
    throw new Error("Provide either 'remainingFraction' or 'remainingPercent', not both.");
  }

  let remainingFraction: number;
  if (input.remainingPercent !== undefined) {
    if (
      typeof input.remainingPercent !== "number" ||
      !Number.isFinite(input.remainingPercent) ||
      input.remainingPercent < 0 ||
      input.remainingPercent > 100
    ) {
      throw new Error("Quota 'remainingPercent' must be a finite number in [0, 100].");
    }
    remainingFraction = Math.round((input.remainingPercent / 100) * 10_000) / 10_000;
  } else if (input.remainingFraction !== undefined) {
    if (
      typeof input.remainingFraction !== "number" ||
      !Number.isFinite(input.remainingFraction) ||
      input.remainingFraction < 0 ||
      input.remainingFraction > 1
    ) {
      throw new Error("Quota 'remainingFraction' must be a finite number in [0, 1].");
    }
    remainingFraction = Math.round(input.remainingFraction * 10_000) / 10_000;
  } else {
    throw new Error(
      "Quota update requires 'remainingPercent' (0..100) or 'remainingFraction' (0..1).",
    );
  }

  if (input.resetsIn !== undefined && input.resetsAt !== undefined) {
    throw new Error("Provide either 'resetsIn' or 'resetsAt', not both.");
  }

  let explicitWindowDurationMs: number | undefined;
  if (input.windowDurationMs !== undefined) {
    if (
      typeof input.windowDurationMs !== "number" ||
      !Number.isFinite(input.windowDurationMs) ||
      input.windowDurationMs < MINUTE_MS ||
      input.windowDurationMs > MAX_DURATION_MS
    ) {
      throw new Error(
        `Quota 'windowDurationMs' must be a finite number between ${MINUTE_MS} (1m) and ${MAX_DURATION_MS} (365d).`,
      );
    }
    explicitWindowDurationMs = Math.round(input.windowDurationMs);
  }

  let resetsAtIso: string;
  if (input.resetsIn !== undefined) {
    const deltaMs = parseDurationToMs(input.resetsIn);
    resetsAtIso = new Date(nowMs + deltaMs).toISOString();
  } else if (input.resetsAt !== undefined) {
    if (typeof input.resetsAt !== "string" || !input.resetsAt.trim()) {
      throw new Error("Quota 'resetsAt' must be a valid ISO-8601 timestamp.");
    }
    const parsed = Date.parse(input.resetsAt);
    if (!Number.isFinite(parsed)) {
      throw new Error(`Invalid ISO-8601 timestamp for 'resetsAt': '${input.resetsAt}'.`);
    }
    if (parsed <= nowMs) {
      throw new Error("Quota 'resetsAt' must be in the future.");
    }
    if (parsed > nowMs + MAX_DURATION_MS) {
      throw new Error("Quota 'resetsAt' cannot be more than 365 days in the future.");
    }
    resetsAtIso = new Date(parsed).toISOString();
  } else {
    const existingWin = account.quota.windows.find(
      (w) => w.kind === input.kind && normalizePoolId(w.poolId) === normalizedPoolId,
    );
    const existingMs = existingWin ? Date.parse(existingWin.resetsAt) : Number.NaN;
    if (Number.isFinite(existingMs) && existingMs > nowMs) {
      resetsAtIso = new Date(existingMs).toISOString();
    } else {
      const defaultDuration =
        explicitWindowDurationMs ??
        getQuotaWindowDurationMs({
          kind: input.kind,
          remainingFraction,
          windowDurationMs: 0,
          resetsAt: new Date(nowMs).toISOString(),
        });
      resetsAtIso = new Date(nowMs + defaultDuration).toISOString();
    }
  }

  const windowDurationMs =
    explicitWindowDurationMs ??
    getQuotaWindowDurationMs({
      kind: input.kind,
      remainingFraction,
      windowDurationMs: 0,
      resetsAt: resetsAtIso,
    });

  const capturedAt = new Date(nowMs).toISOString();
  const prevCapturedAt =
    typeof account.quota.capturedAt === "string" &&
    Number.isFinite(Date.parse(account.quota.capturedAt))
      ? account.quota.capturedAt
      : undefined;
  const nextWindow: QuotaWindow = {
    kind: input.kind,
    ...(normalizedPoolId ? { poolId: normalizedPoolId } : {}),
    remainingFraction,
    windowDurationMs,
    resetsAt: resetsAtIso,
    capturedAt,
    ...(typeof input.remainingUnits === "number" &&
    Number.isFinite(input.remainingUnits) &&
    input.remainingUnits >= 0
      ? { remainingUnits: input.remainingUnits }
      : {}),
    ...(typeof input.totalUnits === "number" &&
    Number.isFinite(input.totalUnits) &&
    input.totalUnits > 0
      ? { totalUnits: input.totalUnits }
      : {}),
  };

  // Preserve original per-window capturedAt on untouched sibling windows so bumping
  // the enclosing snapshot capturedAt never forward-dates stale siblings.
  const kept = account.quota.windows
    .filter((w) => !(w.kind === input.kind && normalizePoolId(w.poolId) === normalizedPoolId))
    .map((w) => ({
      ...w,
      ...(!w.capturedAt && prevCapturedAt ? { capturedAt: prevCapturedAt } : {}),
    }));
  kept.push(nextWindow);

  return {
    capturedAt,
    source: account.quota.source === "mock" ? "mock" : "manual",
    windows: kept,
  };
}

/**
 * Removes a quota window kind (optionally scoped to `poolId`) from an account's QuotaSnapshot.
 */
export function removeAccountQuotaWindow(
  account: AccountRecord,
  kind: QuotaWindowKind,
  nowMs = Date.now(),
  poolId?: string,
): { snapshot: QuotaSnapshot; removed: boolean } {
  if (!VALID_QUOTA_WINDOW_KINDS.has(kind)) {
    throw new Error(
      `Invalid quota window kind '${String(kind)}'. Allowed: ${[...VALID_QUOTA_WINDOW_KINDS].join(", ")}.`,
    );
  }
  const normalizedPoolId = poolId !== undefined ? assertSafePoolId(poolId) : undefined;
  const before = account.quota.windows.length;
  const prevCapturedAt =
    typeof account.quota.capturedAt === "string" &&
    Number.isFinite(Date.parse(account.quota.capturedAt))
      ? account.quota.capturedAt
      : undefined;
  const kept = account.quota.windows
    .filter((w) =>
      normalizedPoolId !== undefined
        ? !(w.kind === kind && normalizePoolId(w.poolId) === normalizedPoolId)
        : w.kind !== kind,
    )
    .map((w) => ({
      ...w,
      ...(!w.capturedAt && prevCapturedAt ? { capturedAt: prevCapturedAt } : {}),
    }));
  const removed = kept.length < before;
  if (!removed) {
    return {
      snapshot: {
        ...account.quota,
        windows: account.quota.windows.map((w) => ({ ...w })),
      },
      removed: false,
    };
  }
  return {
    snapshot: {
      capturedAt: new Date(nowMs).toISOString(),
      source: account.quota.source === "mock" ? "mock" : "manual",
      windows: kept,
    },
    removed: true,
  };
}

export type ClientConnectTarget =
  | "all"
  | "env"
  | "openai"
  | "anthropic"
  | "claude-code"
  | "codex"
  | "cursor"
  | "mcp"
  | "mcp-stdio";

export const VALID_CONNECT_TARGETS: ReadonlySet<ClientConnectTarget> = new Set([
  "all",
  "env",
  "openai",
  "anthropic",
  "claude-code",
  "codex",
  "cursor",
  "mcp",
  "mcp-stdio",
]);

export interface ClientConnectSnippet {
  target: Exclude<ClientConnectTarget, "all">;
  title: string;
  gatewayUrl: string;
  requireAuth: boolean;
  env?: Record<string, string>;
  snippet: string;
  notes: string;
}

function escapeSingleQuotedShell(value: string): string {
  return value.replace(/'/g, "'\\''");
}

function isRegularNonSymlinkFile(filePath: string): boolean {
  try {
    const st = fs.lstatSync(filePath);
    return !st.isSymbolicLink() && st.isFile();
  } catch {
    return false;
  }
}

/**
 * Builds copy-pasteable, secret-free client integration snippets for connecting
 * OpenAI/Anthropic SDKs, Claude Code, Codex, Cursor, and MCP clients to a local
 * Headrace gateway. Never reads or embeds raw auth token values.
 */
export function buildClientConnectSnippets(options: {
  gatewayUrl: string;
  target?: ClientConnectTarget;
  requireAuth?: boolean;
  tokenFilePath?: string;
  headraceHome?: string;
}): ClientConnectSnippet[] {
  const base = options.gatewayUrl.replace(/\/+$/, "");
  const trimmedTokenPath =
    typeof options.tokenFilePath === "string" ? options.tokenFilePath.trim() : "";
  let detectedTokenPath: string | undefined;
  if (typeof options.headraceHome === "string" && options.headraceHome.trim()) {
    const resolvedHome = path.resolve(options.headraceHome.trim());
    const daemonAuthPath = path.join(resolvedHome, "vault", "gateway-auth.token");
    const legacyAuthPath = path.join(resolvedHome, "vault", "gateway.token");
    if (isRegularNonSymlinkFile(daemonAuthPath)) {
      detectedTokenPath = daemonAuthPath;
    } else if (isRegularNonSymlinkFile(legacyAuthPath)) {
      detectedTokenPath = legacyAuthPath;
    }
  }
  if (!detectedTokenPath && trimmedTokenPath && isRegularNonSymlinkFile(trimmedTokenPath)) {
    detectedTokenPath = trimmedTokenPath;
  }

  const requireAuth =
    options.requireAuth === true ||
    (options.requireAuth !== false && detectedTokenPath !== undefined);

  const effectiveExplicitTokenPath = trimmedTokenPath || detectedTokenPath || "";
  const hasExplicitTokenPath = effectiveExplicitTokenPath.length > 0;
  const tokenPath = hasExplicitTokenPath
    ? effectiveExplicitTokenPath
    : "$HOME/.headrace/vault/gateway.token";
  const tokenFileName = path.basename(tokenPath) || "gateway.token";
  const shellTokenExpr = requireAuth
    ? hasExplicitTokenPath
      ? `$(cat '${escapeSingleQuotedShell(tokenPath)}')`
      : '$(cat "$HOME/.headrace/vault/gateway.token")'
    : "headrace-local";
  const mcpConfigJson = JSON.stringify(
    {
      mcpServers: {
        headrace: {
          type: "http",
          url: `${base}/mcp`,
          ...(requireAuth
            ? { headers: { Authorization: "Bearer ${HEADRACE_GATEWAY_TOKEN}" } }
            : {}),
        },
      },
    },
    null,
    2,
  );
  const mcpStdioConfigJson = JSON.stringify(
    {
      mcpServers: {
        headrace: {
          command: "headrace",
          args: ["mcp"],
        },
      },
    },
    null,
    2,
  );

  const all: ClientConnectSnippet[] = [
    {
      target: "env",
      title: "Shell Environment (OpenAI + Anthropic Compatible)",
      gatewayUrl: base,
      requireAuth,
      env: {
        OPENAI_BASE_URL: `${base}/v1`,
        OPENAI_API_KEY: requireAuth ? `<from ${tokenFileName}>` : "headrace-local",
        ANTHROPIC_BASE_URL: base,
        ANTHROPIC_AUTH_TOKEN: requireAuth ? `<from ${tokenFileName}>` : "headrace-local",
      },
      snippet: [
        `export OPENAI_BASE_URL='${escapeSingleQuotedShell(`${base}/v1`)}'`,
        `export OPENAI_API_KEY="${shellTokenExpr}"`,
        `export ANTHROPIC_BASE_URL='${escapeSingleQuotedShell(base)}'`,
        `export ANTHROPIC_AUTH_TOKEN="${shellTokenExpr}"`,
      ].join("\n"),
      notes:
        "Point any OpenAI or Anthropic CLI/SDK in this shell at your local Headrace pool. Use model 'auto', 'headrace/drain_first', 'headrace/quality_first', or any concrete model.",
    },
    {
      target: "openai",
      title: "OpenAI SDK (Node / Python)",
      gatewayUrl: `${base}/v1`,
      requireAuth,
      snippet: [
        "// Node / TypeScript (openai SDK)",
        'import OpenAI from "openai";',
        "const client = new OpenAI({",
        `  baseURL: ${JSON.stringify(`${base}/v1`)},`,
        requireAuth
          ? `  apiKey: process.env.HEADRACE_GATEWAY_TOKEN, // load from ${tokenFileName}`
          : '  apiKey: "headrace-local",',
        "});",
        "const res = await client.chat.completions.create({",
        '  model: "headrace/drain_first", // or "auto", "headrace/quality_first", "gpt-5.3-codex"',
        '  messages: [{ role: "user", content: "Audit this diff for concurrency bugs." }],',
        "});",
      ].join("\n"),
      notes:
        "Supports streaming SSE, developer role, structured text content arrays, max_completion_tokens, and X-Headrace-* routing headers.",
    },
    {
      target: "anthropic",
      title: "Anthropic Messages SDK",
      gatewayUrl: base,
      requireAuth,
      snippet: [
        "// Node / TypeScript (@anthropic-ai/sdk)",
        'import Anthropic from "@anthropic-ai/sdk";',
        "const client = new Anthropic({",
        `  baseURL: ${JSON.stringify(base)},`,
        requireAuth
          ? `  apiKey: process.env.HEADRACE_GATEWAY_TOKEN, // load from ${tokenFileName}`
          : '  apiKey: "headrace-local",',
        "});",
        "const msg = await client.messages.create({",
        '  model: "headrace/balanced",',
        "  max_tokens: 1024,",
        '  messages: [{ role: "user", content: "Summarize the failing test." }],',
        "});",
      ].join("\n"),
      notes:
        "Routes Anthropic Messages API calls (streaming or non-streaming) across your entire pool with automatic 429/401/529 pre-commit failover.",
    },
    {
      target: "claude-code",
      title: "Claude Code via Local Headrace Gateway",
      gatewayUrl: base,
      requireAuth,
      snippet: [
        "# Recommended one-command launcher (auto-loads 0600 vault token & unsets ambient ANTHROPIC_API_KEY):",
        '# headrace wrap claude   # or: eval "$(headrace env --target claude)"',
        `ANTHROPIC_BASE_URL='${escapeSingleQuotedShell(base)}' \\`,
        `ANTHROPIC_AUTH_TOKEN="${shellTokenExpr}" \\`,
        "claude",
      ].join("\n"),
      notes:
        "Tip: run 'headrace wrap claude [args...]' or 'eval \"$(headrace env --target claude)\"' for zero-friction failover without copying token paths. Pointing Claude Code at Headrace gives full /v1/messages + /v1/messages/count_tokens parity (thinking, effort, dated model aliases) and automatic multi-subscription failover (Claude Max #1 -> Claude Max #2 -> Antigravity 3p or native anthropic_compat).",
    },
    {
      target: "codex",
      title: "Codex CLI Custom OpenAI-Compatible Provider",
      gatewayUrl: `${base}/v1`,
      requireAuth,
      snippet: [
        "# Recommended one-command launcher (auto-loads 0600 vault token):",
        '# headrace wrap codex   # or: eval "$(headrace env --target codex)"',
        `OPENAI_BASE_URL='${escapeSingleQuotedShell(`${base}/v1`)}' \\`,
        `OPENAI_API_KEY="${shellTokenExpr}" \\`,
        "codex -m headrace/drain_first",
      ].join("\n"),
      notes:
        "Tip: run 'headrace wrap codex [args...]' or 'eval \"$(headrace env --target codex)\"' for one-command proxy launch. Routes Codex traffic through Headrace's OpenAI-compatible endpoint with virtual preset aliases and spillover tracking.",
    },
    {
      target: "cursor",
      title: "Cursor / OpenAI-Compatible IDE Custom Endpoint",
      gatewayUrl: `${base}/v1`,
      requireAuth,
      snippet: [
        `Override OpenAI Base URL: ${base}/v1`,
        `API Key: ${requireAuth ? `(paste token from ${tokenPath})` : "headrace-local"}`,
        `Custom Models: ${HEADRACE_VIRTUAL_MODELS.join(", ")}`,
      ].join("\n"),
      notes:
        "Add the virtual Headrace model IDs in IDE model settings to switch between balanced, drain_first, quality_first, and conserve_cost routing per chat.",
    },
    {
      target: "mcp",
      title: "MCP Config (26 Tools)",
      gatewayUrl: `${base}/mcp`,
      requireAuth,
      snippet: mcpConfigJson,
      notes: requireAuth
        ? `Exposes all 26 Headrace MCP tools (pool status, live local telemetry, usage & quota runway forecast, telemetry history & subscription ROI, stalled session handoff recovery, cross-model A/B arena, quota alerts, host infra health, multi-model swarm orchestration, routing simulation, Auto-Composer, Hive blackboard/memory/leases/signals, savings audit, and host headroom). Export HEADRACE_GATEWAY_TOKEN from ${tokenPath} before launching your MCP client: export HEADRACE_GATEWAY_TOKEN="${shellTokenExpr}"`
        : "Exposes all 26 Headrace MCP tools (pool status, live local telemetry, usage & quota runway forecast, telemetry history & subscription ROI, stalled session handoff recovery, cross-model A/B arena, quota alerts, host infra health, multi-model swarm orchestration, routing simulation, Auto-Composer, Hive blackboard/memory/leases/signals, savings audit, and host headroom).",
    },
    {
      target: "mcp-stdio",
      title: "MCP Stdio Config (26 Tools, Zero-Token)",
      gatewayUrl: "stdio://headrace",
      requireAuth: false,
      snippet: mcpStdioConfigJson,
      notes:
        "Zero-token local stdio MCP transport exposing all 26 Headrace MCP tools with no running HTTP gateway or auth token required. Add '--allow-live-swarms' to args (e.g. [\"mcp\", \"--allow-live-swarms\"]) only when you explicitly want MCP clients to launch live swarm, arena, or session handoff executions (or '--allow-admin' to also authorize alert acknowledgements/evaluations).",
    },
  ];

  const target = options.target ?? "all";
  if (target === "all") return all;
  return all.filter((item) => item.target === target);
}
