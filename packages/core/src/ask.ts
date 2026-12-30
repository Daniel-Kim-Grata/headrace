import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { redactPotentialSecrets } from "./hiveMemory.js";
import { scrubSensitiveTelemetryText } from "./liveTelemetry.js";
import type {
  AskConsensusParticipant,
  AskConsensusSummary,
  AskUsageSummary,
  ProviderKind,
  RoutingPreset,
  RoutingProfile,
  SwarmRunRecord,
  SwarmWorkerResult,
  TaskClass,
  TaskWeight,
  TrustTier,
} from "./types.js";

export const ASK_MAX_TOKENS_MIN = 1;
export const ASK_MAX_TOKENS_MAX = 128_000;
export const ASK_CONSENSUS_PARALLEL_DEFAULT = 3;
export const ASK_CONSENSUS_PARALLEL_MIN = 2;
export const ASK_CONSENSUS_PARALLEL_MAX = 4;

const MAX_CONSENSUS_GOAL_CHARS = 16_000;
const MAX_EXCERPT_CHARS = 220;

const CANONICAL_TASK_CLASSES: ReadonlySet<TaskClass> = new Set([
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

const VALID_PRESETS: ReadonlySet<RoutingPreset> = new Set([
  "balanced",
  "drain_first",
  "quality_first",
  "conserve_cost",
]);

const VALID_WEIGHTS: ReadonlySet<TaskWeight> = new Set(["light", "medium", "heavy"]);

const VALID_TRUST_TIERS: ReadonlySet<TrustTier> = new Set(["public", "private", "regulated"]);

const TRUST_TIER_RANK: Record<TrustTier, number> = {
  public: 0,
  private: 1,
  regulated: 2,
};

const SAFE_PROFILE_ID_RE = /^[a-z0-9][a-z0-9_-]{1,63}$/;
const HEADER_SAFE_TOKEN_REGEX = /^[\x21-\x7e]+$/;
const UNSAFE_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const PROFILE_ID_SECRET_CHECK_REGEX =
  /(?<![a-z0-9])(?:hr_|hrgw_|sk-|sk_|rk_|pk_|gh[pousr]_|github_pat_|glpat-|xox[baprs]-|xai-|gsk_|hf_|aiza|akia|asia|eyj|acct_|account_|org_|usr_|user_|sub_|cus_|proj_|sess_|workspace_)/i;
const PROFILE_ID_HEX_CHECK_REGEX = /(?<![a-z0-9])[0-9a-f]{32,}(?![a-z0-9])/i;
const PROFILE_ID_UUID_CHECK_REGEX =
  /(?<![a-z0-9])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![a-z0-9])/i;

const FILE_URI_REGEX = /file:\/\/(?:[^\s"'`<>|;:,()[\]{}]|:(?![\s"'`<>|;,()[\]{}]|$))+/gi;
const POSIX_HOME_PATH_REGEX = /(?:\/private)?(?:\/Users|\/home)\/[^\s"'`<>|;:,()[\]{}]+/gi;
const WINDOWS_HOME_PATH_REGEX = /[A-Za-z]:[\\/]Users[\\/][^\s"'`<>|;:,()[\]{}]+/gi;
const TEMP_OR_PRIVATE_PATH_REGEX =
  /(?<![A-Za-z0-9._~-])(?:\/private)?\/(?:var\/folders|tmp)(?:\/[^\s"'`:,;<>|()[\]{}]*|(?=$|[\s"'`:,;<>|()[\]{}!?]|\.(?=$|[\s"'`:,;<>|()[\]{}!?])))/gi;

const EMAIL_REGEX = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const BEARER_INLINE_REGEX = /\bBearer\s+\S{4,}/gi;
const HEADRACE_TOKEN_REGEX = /(?<![A-Za-z0-9])(?:hr|hrgw)_[A-Za-z0-9._-]{6,}(?![A-Za-z0-9])/gi;
const SHORT_SK_TOKEN_REGEX =
  /(?<![A-Za-z0-9])(?:sk-(?:ant|proj|live|test)?-?[A-Za-z0-9_-]{8,}|(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9_-]{6,}|xox[baprs]-[A-Za-z0-9_-]{8,}|xai-[A-Za-z0-9_-]{12,}|(?:gsk|hf)_[A-Za-z0-9_-]{12,}|ya29\.[A-Za-z0-9_.-]{12,})(?![A-Za-z0-9])/gi;
const SHORT_GH_TOKEN_REGEX =
  /(?<![A-Za-z0-9])(?:gh[pousr]_[A-Za-z0-9]{8,}|github_pat_[A-Za-z0-9_]{8,})(?![A-Za-z0-9])/gi;
const SHORT_GOOGLE_KEY_REGEX = /(?<![A-Za-z0-9])AIza[0-9A-Za-z_-]{8,}(?![A-Za-z0-9])/g;
const AWS_KEY_REGEX = /(?<![A-Za-z0-9])(?:AKIA|ASIA)[0-9A-Z]{16}(?![A-Za-z0-9])/g;
const GLPAT_TOKEN_REGEX = /(?<![A-Za-z0-9])glpat-[A-Za-z0-9._-]{6,}(?![A-Za-z0-9])/gi;
const JWT_TOKEN_REGEX =
  /(?<![A-Za-z0-9])eyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}(?![A-Za-z0-9])/g;
const HEX_TOKEN_REGEX = /(?<![A-Za-z0-9])[0-9a-f]{32,}(?![A-Za-z0-9])/gi;
const OPAQUE_ID_REGEX =
  /(?<![A-Za-z0-9])(?:acct|account|org|usr|user|sub|cus|proj|sess|workspace)_[A-Za-z0-9_-]{4,}(?![A-Za-z0-9])/gi;
const UUID_REGEX =
  /(?<![A-Za-z0-9])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![A-Za-z0-9])/gi;

const REDACTION_PLACEHOLDER_REGEX =
  /(?:\[(?:REDACTED|redacted(?:-[a-z0-9_-]+)?)\]|<redacted(?:-[a-z0-9_-]+)?>)/g;

const RESERVED_ASK_WORDS = new Set([
  "headrace",
  "claude",
  "codex",
  "gemini",
  "antigravity",
  "openai",
  "anthropic",
  "google",
  "openrouter",
  "local",
  "custom",
  "other",
  "model",
  "models",
  "account",
  "accounts",
  "profile",
  "profiles",
  "preset",
  "class",
  "tokens",
  "token",
  "tok",
  "score",
  "spillover",
  "consensus",
  "synthesizer",
  "breakdown",
  "gateway",
  "swarm",
  "worker",
  "workers",
  "completed",
  "failed",
  "cancelled",
  "running",
  "pending",
  "unknown",
  "redacted",
  "admin",
  "root",
  "user",
  "home",
  "system",
  "prompt",
  "error",
  "status",
  "balanced",
  "private",
  "public",
  "regulated",
  "light",
  "medium",
  "heavy",
  "attempts",
]);

export class AskValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AskValidationError";
  }
}

export interface AskChatMessage {
  role: "system" | "user";
  content: string;
}

export interface BuildAskGatewayRequestOptions {
  prompt: string;
  systemPrompt?: string;
  model?: string;
  profile?: string;
  preset?: RoutingPreset;
  taskClass?: TaskClass;
  weight?: TaskWeight;
  trustTier?: TrustTier;
  requireZeroDataRetention?: boolean;
  stream?: boolean;
  maxTokens?: number;
  dryRun?: boolean;
  bearerToken?: string;
  homeDir?: string;
}

export interface AskGatewayRequest {
  path: "/v1/chat/completions" | "/api/route/explain";
  method: "POST";
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

export interface BuildConsensusSwarmRequestOptions {
  prompt: string;
  systemPrompt?: string;
  parallel?: number;
  crossFamily?: boolean;
  dryRun?: boolean;
  preset?: RoutingPreset;
  trustTier?: TrustTier;
  requireZeroDataRetention?: boolean;
  profile?: RoutingProfile | null;
  workspaceId?: string;
}

export interface ConsensusSwarmRequestBody {
  topology: "fanout";
  goal: string;
  fanoutCount: number;
  maxParallel: number;
  crossFamily: boolean;
  runSynthesizer: true;
  dryRun: boolean;
  preset: RoutingPreset;
  trustTier: TrustTier;
  requireZeroDataRetention: boolean;
  workspaceId?: string;
}

export interface AskProvenanceInfo {
  provider?: string;
  modelId?: string;
  accountId?: string;
  tokens?: number | AskUsageSummary;
  profile?: string;
  preset?: string;
  taskClass?: string;
  score?: number | string;
  spilloverUrgency?: number | string;
  attempts?: number;
  viaGateway?: boolean;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function safeRealpathSync(target: string): string | undefined {
  try {
    return fs.realpathSync(target);
  } catch {
    return undefined;
  }
}

function extractUsernameFromHomeDir(dirPath: string | undefined): string | undefined {
  if (!dirPath) return undefined;
  const match = dirPath.match(/(?:\/Users|\/home|[A-Za-z]:[\\/]Users)[\\/]([^\\/]+)/i);
  const candidate = match?.[1]?.trim();
  return candidate && candidate.length >= 3 ? candidate : undefined;
}

function resolveHostOsUsernames(homeDir: string): string[] {
  const candidates = new Set<string>();
  try {
    const u = os.userInfo().username?.trim();
    if (u && u.length >= 3) candidates.add(u);
  } catch {
    // Environments without /etc/passwd entries may throw.
  }
  const homeUser = extractUsernameFromHomeDir(homeDir);
  if (homeUser) candidates.add(homeUser);
  const realHomeUser = extractUsernameFromHomeDir(safeRealpathSync(homeDir));
  if (realHomeUser) candidates.add(realHomeUser);
  const procHomeUser = extractUsernameFromHomeDir(os.homedir());
  if (procHomeUser) candidates.add(procHomeUser);
  const realProcHomeUser = extractUsernameFromHomeDir(safeRealpathSync(os.homedir()));
  if (realProcHomeUser) candidates.add(realProcHomeUser);

  return [...candidates]
    .filter((u) => u.length >= 3 && !RESERVED_ASK_WORDS.has(u.toLowerCase()))
    .sort((a, b) => b.length - a.length);
}

function replaceOutsideRedactionPlaceholders(
  text: string,
  replacer: (segment: string) => string,
): string {
  let out = "";
  let lastIndex = 0;
  for (const match of text.matchAll(REDACTION_PLACEHOLDER_REGEX)) {
    const idx = match.index ?? 0;
    if (idx > lastIndex) {
      out += replacer(text.slice(lastIndex, idx));
    }
    out += match[0];
    lastIndex = idx + match[0].length;
  }
  if (lastIndex < text.length) {
    out += replacer(text.slice(lastIndex));
  }
  return out;
}

/**
 * Strips 7-bit CSI/OSC/DCS/SOS/PM/APC/2-byte ESC sequences, 8-bit C1 sequences
 * (`0x80..0x9f`), and remaining control characters in O(n) time.
 */
function stripAskAnsiAndControlChars(raw: string, preserveNewlines: boolean): string {
  if (typeof raw !== "string" || !raw) return "";
  let out = "";
  let i = 0;
  const len = raw.length;
  while (i < len) {
    const code = raw.charCodeAt(i);
    if (code === 0x1b) {
      const next = i + 1 < len ? raw.charCodeAt(i + 1) : -1;
      if (next === 0x5b) {
        // 7-bit CSI: ESC [ [0-?]* [ -/]* [@-~]
        i += 2;
        while (i < len && raw.charCodeAt(i) >= 0x30 && raw.charCodeAt(i) <= 0x3f) i += 1;
        while (i < len && raw.charCodeAt(i) >= 0x20 && raw.charCodeAt(i) <= 0x2f) i += 1;
        if (i < len && raw.charCodeAt(i) >= 0x40 && raw.charCodeAt(i) <= 0x7e) i += 1;
        continue;
      }
      if (next === 0x5d || next === 0x50 || next === 0x58 || next === 0x5e || next === 0x5f) {
        // 7-bit OSC / DCS / SOS / PM / APC terminated by BEL, 8-bit ST, or ESC \
        i += 2;
        while (i < len) {
          const c = raw.charCodeAt(i);
          if (c === 0x07 || c === 0x9c) {
            i += 1;
            break;
          }
          if (c === 0x1b && i + 1 < len && raw.charCodeAt(i + 1) === 0x5c) {
            i += 2;
            break;
          }
          i += 1;
        }
        continue;
      }
      i += next >= 0x40 && next <= 0x7e ? 2 : 1;
      continue;
    }
    if (code === 0x9b) {
      // 8-bit C1 CSI
      i += 1;
      while (i < len && raw.charCodeAt(i) >= 0x30 && raw.charCodeAt(i) <= 0x3f) i += 1;
      while (i < len && raw.charCodeAt(i) >= 0x20 && raw.charCodeAt(i) <= 0x2f) i += 1;
      if (i < len && raw.charCodeAt(i) >= 0x40 && raw.charCodeAt(i) <= 0x7e) i += 1;
      continue;
    }
    if (code === 0x9d || code === 0x90 || code === 0x98 || code === 0x9e || code === 0x9f) {
      // 8-bit C1 OSC / DCS / SOS / PM / APC terminated by ST (0x9c), BEL (0x07), or ESC \
      i += 1;
      while (i < len) {
        const c = raw.charCodeAt(i);
        if (c === 0x07 || c === 0x9c) {
          i += 1;
          break;
        }
        if (c === 0x1b && i + 1 < len && raw.charCodeAt(i + 1) === 0x5c) {
          i += 2;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (code === 0x0d) {
      if (preserveNewlines && i + 1 < len && raw.charCodeAt(i + 1) === 0x0a) {
        out += "\n";
        i += 2;
      } else {
        out += " ";
        i += 1;
      }
      continue;
    }
    if (code === 0x0a) {
      out += preserveNewlines ? "\n" : " ";
      i += 1;
      continue;
    }
    if (code === 0x09) {
      out += " ";
      i += 1;
      continue;
    }
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      i += 1;
      continue;
    }
    out += raw[i] ?? "";
    i += 1;
  }
  return out;
}

/**
 * Strips full 7-bit CSI/OSC/DCS/SOS/PM/APC + 8-bit C1 ANSI sequences and scrubs
 * secrets/tokens, emails, UUIDs, opaque IDs, file:// URIs, home/tmp subpaths,
 * and the host OS username.
 */
export function scrubAskText(text: string, homeDir = os.homedir()): string {
  if (typeof text !== "string" || !text) return "";
  let out = stripAskAnsiAndControlChars(text, true);

  out = out
    .replace(FILE_URI_REGEX, "<redacted-path>")
    .replace(WINDOWS_HOME_PATH_REGEX, "<redacted-path>");

  const normalizeDirVariant = (value: string | undefined): string | undefined => {
    if (typeof value !== "string") return undefined;
    const trimmed = value.replace(/[\\/]+$/, "");
    if (trimmed.length <= 1 || trimmed === "/" || /^[A-Za-z]:$/.test(trimmed)) {
      return undefined;
    }
    return trimmed;
  };

  const resolvedHome = path.resolve(homeDir);
  const processHome = path.resolve(os.homedir());
  const homeVariants = [
    ...new Set(
      [
        homeDir,
        resolvedHome,
        safeRealpathSync(homeDir),
        os.homedir(),
        processHome,
        safeRealpathSync(os.homedir()),
      ]
        .map(normalizeDirVariant)
        .filter((v): v is string => typeof v === "string"),
    ),
  ].sort((a, b) => b.length - a.length);

  const pathBoundarySuffix =
    "(?:[\\\\/][^\\s\"'`<>|;:,()\\[\\]{}]*|(?=$|[\\s\"'`<>|;:,()\\[\\]{}!?]|\\.(?=$|[\\s\"'`<>|;:,()\\[\\]{}!?])))";

  for (const h of homeVariants) {
    const prefix = h.startsWith("/") && !/^\/private\//i.test(h) ? "(?:/private)?" : "";
    out = out.replace(
      new RegExp(`(?<![A-Za-z0-9._~-])${prefix}${escapeRegex(h)}${pathBoundarySuffix}`, "gi"),
      "<redacted-path>",
    );
  }

  const tmpVariants = [
    ...new Set(
      [os.tmpdir(), path.resolve(os.tmpdir()), safeRealpathSync(os.tmpdir())]
        .map(normalizeDirVariant)
        .filter((v): v is string => typeof v === "string"),
    ),
  ].sort((a, b) => b.length - a.length);

  for (const t of tmpVariants) {
    const prefix = t.startsWith("/") && !/^\/private\//i.test(t) ? "(?:/private)?" : "";
    out = out.replace(
      new RegExp(`(?<![A-Za-z0-9._~-])${prefix}${escapeRegex(t)}${pathBoundarySuffix}`, "gi"),
      "<redacted-path>",
    );
  }

  out = out
    .replace(POSIX_HOME_PATH_REGEX, "<redacted-path>")
    .replace(WINDOWS_HOME_PATH_REGEX, "<redacted-path>")
    .replace(TEMP_OR_PRIVATE_PATH_REGEX, "<redacted-path>");

  out = redactPotentialSecrets(out)
    .replace(BEARER_INLINE_REGEX, "Bearer [REDACTED]")
    .replace(HEADRACE_TOKEN_REGEX, "[REDACTED]")
    .replace(SHORT_SK_TOKEN_REGEX, "[REDACTED]")
    .replace(GLPAT_TOKEN_REGEX, "[REDACTED]")
    .replace(SHORT_GH_TOKEN_REGEX, "[REDACTED]")
    .replace(SHORT_GOOGLE_KEY_REGEX, "[REDACTED]")
    .replace(AWS_KEY_REGEX, "[REDACTED]")
    .replace(JWT_TOKEN_REGEX, "[REDACTED]")
    .replace(EMAIL_REGEX, "[redacted-email]")
    .replace(OPAQUE_ID_REGEX, "[redacted-id]")
    .replace(UUID_REGEX, "[redacted-uuid]")
    .replace(HEX_TOKEN_REGEX, "[REDACTED]");

  for (const username of resolveHostOsUsernames(homeDir)) {
    const boundaryUserRegex = new RegExp(
      `(?<![A-Za-z0-9])${escapeRegex(username)}(?![A-Za-z0-9])`,
      "gi",
    );
    out = replaceOutsideRedactionPlaceholders(out, (segment) =>
      segment.replace(boundaryUserRegex, "[redacted-user]"),
    );
  }

  return out.trim();
}

function scrubSingleLine(text: string, homeDir?: string): string {
  if (typeof text !== "string" || !text) return "";
  return scrubSensitiveTelemetryText(scrubAskText(text, homeDir)).replace(/\s+/g, " ").trim();
}

function containsHostOsUsername(value: string, homeDir: string): boolean {
  if (!value) return false;
  for (const username of resolveHostOsUsernames(homeDir)) {
    const boundaryUserRegex = new RegExp(
      `(?<![A-Za-z0-9])${escapeRegex(username)}(?![A-Za-z0-9])`,
      "i",
    );
    if (boundaryUserRegex.test(value)) {
      return true;
    }
  }
  return false;
}

/**
 * Strictly validates a routing profile ID for `headrace ask` requests.
 * Matches `^[a-z0-9][a-z0-9_-]{1,63}$` (untrimmed values rejected) and blocks
 * prototype keys, unanchored secret/opaque prefixes, UUIDs, unanchored 32+-hex
 * strings, and the host OS username.
 */
export function assertSafeAskProfileId(raw: string, homeDir = os.homedir()): string {
  if (typeof raw !== "string" || raw !== raw.trim()) {
    throw new AskValidationError(
      "Invalid profile ID: expected 2..64 lowercase letters, digits, '-' or '_'.",
    );
  }
  if (
    !SAFE_PROFILE_ID_RE.test(raw) ||
    UNSAFE_OBJECT_KEYS.has(raw.toLowerCase()) ||
    PROFILE_ID_SECRET_CHECK_REGEX.test(raw) ||
    PROFILE_ID_UUID_CHECK_REGEX.test(raw) ||
    PROFILE_ID_HEX_CHECK_REGEX.test(raw) ||
    redactPotentialSecrets(raw) !== raw ||
    containsHostOsUsername(raw, homeDir)
  ) {
    throw new AskValidationError(
      "Invalid profile ID: must be 2..64 lowercase alphanumeric/'-'/'_' characters and not a secret, opaque token, or host username.",
    );
  }
  return raw;
}

function assertMaxTokens(maxTokens: number): number {
  if (
    typeof maxTokens !== "number" ||
    !Number.isInteger(maxTokens) ||
    maxTokens < ASK_MAX_TOKENS_MIN ||
    maxTokens > ASK_MAX_TOKENS_MAX
  ) {
    throw new AskValidationError(
      `maxTokens must be an integer between ${ASK_MAX_TOKENS_MIN} and ${ASK_MAX_TOKENS_MAX}.`,
    );
  }
  return maxTokens;
}

function assertConsensusParallel(parallel: number): number {
  if (
    typeof parallel !== "number" ||
    !Number.isInteger(parallel) ||
    parallel < ASK_CONSENSUS_PARALLEL_MIN ||
    parallel > ASK_CONSENSUS_PARALLEL_MAX
  ) {
    throw new AskValidationError(
      `Consensus parallel must be an integer between ${ASK_CONSENSUS_PARALLEL_MIN} and ${ASK_CONSENSUS_PARALLEL_MAX}.`,
    );
  }
  return parallel;
}

export function resolveMonotonicTrustTier(
  requested?: TrustTier,
  profileTrustTier?: TrustTier,
): TrustTier {
  if (requested && !VALID_TRUST_TIERS.has(requested)) {
    throw new AskValidationError(`Invalid trustTier '${String(requested)}'.`);
  }
  if (profileTrustTier && !VALID_TRUST_TIERS.has(profileTrustTier)) {
    throw new AskValidationError(`Invalid profile trustTier '${String(profileTrustTier)}'.`);
  }
  if (requested && profileTrustTier) {
    return TRUST_TIER_RANK[requested] >= TRUST_TIER_RANK[profileTrustTier]
      ? requested
      : profileTrustTier;
  }
  return requested ?? profileTrustTier ?? "private";
}

/**
 * Trims and validates a non-empty prompt and optionally prepends a system message.
 */
export function buildAskMessages(prompt: string, systemPrompt?: string): AskChatMessage[] {
  if (typeof prompt !== "string") {
    throw new AskValidationError("Prompt must be a non-empty string.");
  }
  const trimmedPrompt = prompt.trim();
  if (!trimmedPrompt) {
    throw new AskValidationError("Prompt must be a non-empty string.");
  }

  const messages: AskChatMessage[] = [];
  if (systemPrompt !== undefined) {
    if (typeof systemPrompt !== "string") {
      throw new AskValidationError("System prompt must be a string.");
    }
    const trimmedSystem = systemPrompt.trim();
    if (trimmedSystem) {
      messages.push({ role: "system", content: trimmedSystem });
    }
  }
  messages.push({ role: "user", content: trimmedPrompt });
  return messages;
}

/**
 * Builds headers and JSON payload for `POST /v1/chat/completions` or
 * `POST /api/route/explain` (when `dryRun: true`).
 */
export function buildAskGatewayRequest(opts: BuildAskGatewayRequestOptions): AskGatewayRequest {
  const messages = buildAskMessages(opts.prompt, opts.systemPrompt);
  const trimmedPrompt = opts.prompt.trim();

  let profile: string | undefined;
  if (opts.profile !== undefined) {
    if (typeof opts.profile !== "string") {
      throw new AskValidationError("Profile must be a non-empty string.");
    }
    profile = assertSafeAskProfileId(opts.profile, opts.homeDir);
  }

  if (opts.preset !== undefined && !VALID_PRESETS.has(opts.preset)) {
    throw new AskValidationError(`Invalid preset '${String(opts.preset)}'.`);
  }
  if (opts.taskClass !== undefined && !CANONICAL_TASK_CLASSES.has(opts.taskClass)) {
    throw new AskValidationError(`Invalid taskClass '${String(opts.taskClass)}'.`);
  }
  if (opts.weight !== undefined && !VALID_WEIGHTS.has(opts.weight)) {
    throw new AskValidationError(`Invalid weight '${String(opts.weight)}'.`);
  }
  if (opts.trustTier !== undefined && !VALID_TRUST_TIERS.has(opts.trustTier)) {
    throw new AskValidationError(`Invalid trustTier '${String(opts.trustTier)}'.`);
  }

  let validatedMaxTokens: number | undefined;
  if (opts.maxTokens !== undefined) {
    validatedMaxTokens = assertMaxTokens(opts.maxTokens);
  }

  let bearerToken: string | undefined;
  if (opts.bearerToken !== undefined && opts.bearerToken !== "") {
    if (typeof opts.bearerToken !== "string" || !HEADER_SAFE_TOKEN_REGEX.test(opts.bearerToken)) {
      throw new AskValidationError("Gateway auth token contains invalid header characters.");
    }
    bearerToken = opts.bearerToken;
  }

  let cleanModel: string | undefined;
  if (opts.model !== undefined) {
    if (typeof opts.model !== "string") {
      throw new AskValidationError("Model must be a string.");
    }
    const trimmedModel = opts.model.trim();
    if (trimmedModel) {
      if (/[\r\n\0]/.test(trimmedModel)) {
        throw new AskValidationError("Model contains invalid control characters.");
      }
      cleanModel = trimmedModel;
    }
  }

  if (opts.dryRun === true) {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json",
      ...(bearerToken ? { authorization: `Bearer ${bearerToken}` } : {}),
    };
    const body: Record<string, unknown> = {
      promptSummary: trimmedPrompt.slice(0, 120),
      ...(profile ? { profile } : {}),
      ...(opts.taskClass ? { taskClass: opts.taskClass } : {}),
      ...(opts.preset ? { preset: opts.preset } : !profile ? { preset: "balanced" } : {}),
      ...(opts.weight ? { weight: opts.weight } : !profile ? { weight: "medium" } : {}),
      ...(opts.trustTier
        ? { trustTier: opts.trustTier }
        : !profile
          ? { trustTier: "private" }
          : {}),
      ...(opts.requireZeroDataRetention !== undefined
        ? { requireZeroDataRetention: opts.requireZeroDataRetention }
        : {}),
      ...(cleanModel ? { preferredModel: cleanModel } : {}),
    };
    return {
      path: "/api/route/explain",
      method: "POST",
      headers,
      body,
    };
  }

  const headers: Record<string, string> = {
    "content-type": "application/json",
    ...(profile ? { "x-headrace-profile": profile } : {}),
    ...(opts.taskClass ? { "x-headrace-task-class": opts.taskClass } : {}),
    ...(opts.preset
      ? { "x-headrace-preset": opts.preset }
      : !profile
        ? { "x-headrace-preset": "balanced" }
        : {}),
    ...(opts.weight
      ? { "x-headrace-weight": opts.weight }
      : !profile
        ? { "x-headrace-weight": "medium" }
        : {}),
    ...(opts.trustTier
      ? { "x-headrace-trust-tier": opts.trustTier }
      : !profile
        ? { "x-headrace-trust-tier": "private" }
        : {}),
    ...(opts.requireZeroDataRetention !== undefined
      ? { "x-headrace-zero-retention": String(opts.requireZeroDataRetention) }
      : !profile
        ? { "x-headrace-zero-retention": "false" }
        : {}),
    ...(bearerToken ? { authorization: `Bearer ${bearerToken}` } : {}),
  };

  const modelToSend = cleanModel ?? (profile ? "auto" : `headrace/${opts.preset ?? "balanced"}`);
  const body: Record<string, unknown> = {
    model: modelToSend,
    stream: opts.stream === true,
    messages,
    ...(validatedMaxTokens !== undefined ? { max_tokens: validatedMaxTokens } : {}),
  };

  return {
    path: "/v1/chat/completions",
    method: "POST",
    headers,
    body,
  };
}

/**
 * Validates consensus parameters (`parallel` in `2..4`, default `3`; `crossFamily` default `true`)
 * and builds the `POST /api/swarms` fanout+synthesis request body with monotonic profile security.
 */
export function buildConsensusSwarmRequest(
  opts: BuildConsensusSwarmRequestOptions,
): ConsensusSwarmRequestBody {
  const messages = buildAskMessages(opts.prompt, opts.systemPrompt);
  const sysMsg = messages.find((m) => m.role === "system")?.content;
  const userMsg = messages.find((m) => m.role === "user")?.content ?? "";
  const combinedGoal = sysMsg ? `System instruction:\n${sysMsg}\n\nRequest:\n${userMsg}` : userMsg;
  if (combinedGoal.length > MAX_CONSENSUS_GOAL_CHARS) {
    throw new AskValidationError(
      `Consensus prompt exceeds maximum length of ${MAX_CONSENSUS_GOAL_CHARS} characters.`,
    );
  }

  const parallel =
    opts.parallel !== undefined
      ? assertConsensusParallel(opts.parallel)
      : ASK_CONSENSUS_PARALLEL_DEFAULT;
  const crossFamily = opts.crossFamily !== false;
  const dryRun = opts.dryRun === true;

  const preset = opts.preset ?? opts.profile?.preset ?? "balanced";
  if (!VALID_PRESETS.has(preset)) {
    throw new AskValidationError(`Invalid preset '${String(preset)}'.`);
  }

  const trustTier = resolveMonotonicTrustTier(opts.trustTier, opts.profile?.trustTier);
  const requireZeroDataRetention =
    opts.requireZeroDataRetention === true || opts.profile?.requireZeroDataRetention === true;

  const workspaceId =
    typeof opts.workspaceId === "string" && opts.workspaceId.trim()
      ? opts.workspaceId.trim()
      : undefined;

  return {
    topology: "fanout",
    goal: combinedGoal,
    fanoutCount: parallel,
    maxParallel: parallel,
    crossFamily,
    runSynthesizer: true,
    dryRun,
    preset,
    trustTier,
    requireZeroDataRetention,
    ...(workspaceId ? { workspaceId } : {}),
  };
}

function asNonNegInt(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined;
  return Math.floor(value);
}

function parseUsageRecord(obj: Record<string, unknown>): AskUsageSummary | undefined {
  // OpenAI style: prompt_tokens / completion_tokens / total_tokens
  const oaPrompt = asNonNegInt(obj.prompt_tokens);
  const oaCompletion = asNonNegInt(obj.completion_tokens);
  const oaTotal = asNonNegInt(obj.total_tokens);
  if (oaPrompt !== undefined || oaCompletion !== undefined || oaTotal !== undefined) {
    const promptTokens = oaPrompt ?? 0;
    const completionTokens = oaCompletion ?? 0;
    const totalTokens = oaTotal ?? promptTokens + completionTokens;
    return { promptTokens, completionTokens, totalTokens };
  }

  // Anthropic style: input_tokens / output_tokens
  const anthInput = asNonNegInt(obj.input_tokens);
  const anthOutput = asNonNegInt(obj.output_tokens);
  if (anthInput !== undefined || anthOutput !== undefined) {
    const promptTokens = anthInput ?? 0;
    const completionTokens = anthOutput ?? 0;
    return {
      promptTokens,
      completionTokens,
      totalTokens: promptTokens + completionTokens,
    };
  }

  // Internal camelCase CompletionUsage style: promptTokens / completionTokens / totalTokens
  const camelPrompt = asNonNegInt(obj.promptTokens);
  const camelCompletion = asNonNegInt(obj.completionTokens);
  const camelTotal = asNonNegInt(obj.totalTokens);
  if (camelPrompt !== undefined || camelCompletion !== undefined || camelTotal !== undefined) {
    const promptTokens = camelPrompt ?? 0;
    const completionTokens = camelCompletion ?? 0;
    const totalTokens = camelTotal ?? promptTokens + completionTokens;
    return { promptTokens, completionTokens, totalTokens };
  }

  return undefined;
}

/**
 * Normalizes OpenAI (`prompt_tokens`/`completion_tokens`/`total_tokens`),
 * Anthropic (`input_tokens`/`output_tokens`), and internal usage objects from
 * either a response envelope or a raw usage object.
 */
export function extractAskUsageFromEnvelope(raw: unknown): AskUsageSummary | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;

  if (obj.usage && typeof obj.usage === "object" && !Array.isArray(obj.usage)) {
    const nested = parseUsageRecord(obj.usage as Record<string, unknown>);
    if (nested) return nested;
  }
  if (obj.message && typeof obj.message === "object" && !Array.isArray(obj.message)) {
    const msgObj = obj.message as Record<string, unknown>;
    if (msgObj.usage && typeof msgObj.usage === "object" && !Array.isArray(msgObj.usage)) {
      const msgUsage = parseUsageRecord(msgObj.usage as Record<string, unknown>);
      if (msgUsage) return msgUsage;
    }
  }
  return parseUsageRecord(obj);
}

function extractWorkerTokens(worker: SwarmWorkerResult | undefined): number | undefined {
  const usage = worker?.usage;
  if (!usage || typeof usage !== "object") return undefined;
  const total = asNonNegInt(usage.totalTokens);
  if (total !== undefined) return total;
  const input = asNonNegInt(usage.inputTokens) ?? 0;
  const output = asNonNegInt(usage.outputTokens) ?? 0;
  const thinking = asNonNegInt(usage.thinkingTokens) ?? 0;
  const sum = input + output + thinking;
  return sum > 0 ? sum : undefined;
}

function truncateExcerpt(text: string, maxChars = MAX_EXCERPT_CHARS): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(1, maxChars - 3)).trimEnd()}...`;
}

/**
 * Extracts synthesized consensus text (falling back cleanly to worker outputs if
 * synthesis is absent) plus scrubbed per-worker breakdown, total tokens, and duration.
 */
export function extractConsensusSummary(
  record: SwarmRunRecord,
  homeDir = os.homedir(),
): AskConsensusSummary {
  const workers = Array.isArray(record.results) ? record.results : [];
  let totalTokens = 0;
  let workerDurationMax = 0;
  let hasDuration = false;

  const participants: AskConsensusParticipant[] = workers.map((w) => {
    const tokens = extractWorkerTokens(w);
    if (tokens !== undefined) totalTokens += tokens;
    const durationMs =
      typeof w.durationMs === "number" && Number.isFinite(w.durationMs) && w.durationMs >= 0
        ? Math.round(w.durationMs)
        : undefined;
    if (durationMs !== undefined) {
      hasDuration = true;
      workerDurationMax = Math.max(workerDurationMax, durationMs);
    }

    const rawExcerpt =
      typeof w.output === "string" && w.output.trim()
        ? w.output
        : typeof w.error === "string" && w.error.trim()
          ? `Error: ${w.error}`
          : "";
    const excerpt = truncateExcerpt(scrubSingleLine(rawExcerpt, homeDir));

    const modelId = w.modelId ? scrubSingleLine(w.modelId, homeDir) || undefined : undefined;
    const accountId = w.accountId ? scrubSingleLine(w.accountId, homeDir) || undefined : undefined;
    const provider: ProviderKind | undefined = w.provider;

    return {
      workerId: scrubSingleLine(w.workerId || "worker", homeDir) || "worker",
      ...(provider ? { provider } : {}),
      ...(modelId ? { modelId } : {}),
      ...(accountId ? { accountId } : {}),
      status: scrubSingleLine(w.status || "unknown", homeDir) || "unknown",
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(tokens !== undefined ? { tokens } : {}),
      excerpt,
    };
  });

  const synthTokens = extractWorkerTokens(record.synthesis);
  if (synthTokens !== undefined) {
    totalTokens += synthTokens;
  }

  let consensusText = "";
  if (typeof record.synthesis?.output === "string" && record.synthesis.output.trim()) {
    consensusText = scrubAskText(record.synthesis.output, homeDir);
  } else if (typeof record.summary === "string" && record.summary.trim()) {
    consensusText = scrubAskText(record.summary, homeDir);
  } else {
    const fallbackBlocks: string[] = [];
    for (const w of workers) {
      if (typeof w.output !== "string" || !w.output.trim()) continue;
      const cleanOut = scrubAskText(w.output, homeDir);
      if (!cleanOut) continue;
      const tag = scrubSingleLine(w.modelId || w.workerId || "worker", homeDir) || "worker";
      fallbackBlocks.push(`[${tag}]\n${cleanOut}`);
    }
    if (fallbackBlocks.length > 0) {
      consensusText = fallbackBlocks.join("\n\n");
    } else if (typeof record.error === "string" && record.error.trim()) {
      consensusText = scrubAskText(record.error, homeDir);
    }
  }

  let durationMs: number | undefined;
  const createdMs = Date.parse(String(record.createdAt ?? ""));
  const completedMs = Date.parse(String(record.completedAt ?? ""));
  if (Number.isFinite(createdMs) && Number.isFinite(completedMs) && completedMs >= createdMs) {
    durationMs = Math.round(completedMs - createdMs);
  } else if (hasDuration) {
    const synthDur =
      typeof record.synthesis?.durationMs === "number" &&
      Number.isFinite(record.synthesis.durationMs) &&
      record.synthesis.durationMs >= 0
        ? Math.round(record.synthesis.durationMs)
        : 0;
    durationMs = workerDurationMax + synthDur;
  }

  const synthesizerModelId = record.synthesis?.modelId
    ? scrubSingleLine(record.synthesis.modelId, homeDir) || undefined
    : undefined;
  const synthesizerAccountId = record.synthesis?.accountId
    ? scrubSingleLine(record.synthesis.accountId, homeDir) || undefined
    : undefined;

  return {
    swarmId: scrubSingleLine(record.swarmId || "swarm", homeDir) || "swarm",
    status: scrubSingleLine(record.status || "unknown", homeDir) || "unknown",
    consensusText,
    ...(synthesizerModelId ? { synthesizerModelId } : {}),
    ...(synthesizerAccountId ? { synthesizerAccountId } : {}),
    participants,
    totalTokens,
    ...(durationMs !== undefined ? { durationMs } : {}),
  };
}

/**
 * Formats a crisp zero-PII/zero-ANSI single-line provenance footer:
 * `[provider/model · account · tokens · preset=... · class=...]`.
 */
export function formatAskProvenanceFooter(info: AskProvenanceInfo, homeDir = os.homedir()): string {
  const parts: string[] = [];

  const provider = info.provider ? scrubSingleLine(info.provider, homeDir) : "";
  const modelId = info.modelId ? scrubSingleLine(info.modelId, homeDir) : "";
  if (provider && modelId) {
    parts.push(`${provider}/${modelId}`);
  } else if (modelId) {
    parts.push(modelId);
  } else if (provider) {
    parts.push(provider);
  } else {
    parts.push("unknown");
  }

  if (info.accountId) {
    const acc = scrubSingleLine(info.accountId, homeDir);
    if (acc) parts.push(acc);
  }

  let tokenCount: number | undefined;
  if (typeof info.tokens === "number" && Number.isFinite(info.tokens) && info.tokens >= 0) {
    tokenCount = Math.round(info.tokens);
  } else if (info.tokens && typeof info.tokens === "object") {
    const total = asNonNegInt(info.tokens.totalTokens);
    if (total !== undefined) tokenCount = total;
  }
  if (tokenCount !== undefined) {
    parts.push(`${tokenCount} tok`);
  }

  if (info.profile) {
    const prof = scrubSingleLine(info.profile, homeDir);
    if (prof) parts.push(`profile=${prof}`);
  }

  if (info.preset) {
    const preset = scrubSingleLine(info.preset, homeDir);
    if (preset) parts.push(`preset=${preset}`);
  }

  if (info.taskClass) {
    const cls = scrubSingleLine(info.taskClass, homeDir);
    if (cls) parts.push(`class=${cls}`);
  }

  if (info.score !== undefined) {
    const scoreStr =
      typeof info.score === "number" && Number.isFinite(info.score)
        ? info.score.toFixed(3)
        : scrubSingleLine(String(info.score), homeDir);
    if (scoreStr) parts.push(`score=${scoreStr}`);
  }

  if (info.spilloverUrgency !== undefined) {
    const spillStr =
      typeof info.spilloverUrgency === "number" && Number.isFinite(info.spilloverUrgency)
        ? info.spilloverUrgency.toFixed(2)
        : scrubSingleLine(String(info.spilloverUrgency), homeDir);
    if (spillStr) parts.push(`spillover=${spillStr}`);
  }

  if (typeof info.attempts === "number" && Number.isInteger(info.attempts) && info.attempts > 0) {
    parts.push(`attempts=${info.attempts}`);
  }

  return `[${parts.join(" · ")}]`;
}

/**
 * Formats a synthesized consensus answer followed by a compact scrubbed per-model breakdown.
 */
export function formatConsensusOutput(
  summary: AskConsensusSummary,
  homeDir = os.homedir(),
): string {
  const lines: string[] = [];
  const answer = scrubAskText(summary.consensusText || "", homeDir);
  if (answer) {
    lines.push(answer);
  } else {
    lines.push("(No consensus response produced.)");
  }

  const participants = Array.isArray(summary.participants) ? summary.participants : [];
  const completedCount = participants.filter((p) => p.status === "completed").length;
  const metaParts: string[] = [
    `${completedCount}/${participants.length} models`,
    `${Math.max(0, Math.round(summary.totalTokens || 0))} tok`,
  ];
  if (typeof summary.durationMs === "number" && Number.isFinite(summary.durationMs)) {
    metaParts.push(`${Math.max(0, Math.round(summary.durationMs))}ms`);
  }
  if (summary.synthesizerModelId) {
    const synthModel = scrubSingleLine(summary.synthesizerModelId, homeDir);
    if (synthModel) metaParts.push(`synthesizer=${synthModel}`);
  }

  lines.push("");
  lines.push(`--- Consensus Breakdown (${metaParts.join(" · ")}) ---`);

  if (participants.length === 0) {
    lines.push("  (no worker details recorded)");
  } else {
    for (const p of participants) {
      const id = scrubSingleLine(p.workerId || "worker", homeDir) || "worker";
      const status = scrubSingleLine(p.status || "unknown", homeDir) || "unknown";
      const prov = p.provider ? scrubSingleLine(p.provider, homeDir) : "";
      const mod = p.modelId ? scrubSingleLine(p.modelId, homeDir) : "";
      const target = prov && mod ? `${prov}/${mod}` : mod || prov || "unassigned";
      const acc = p.accountId ? scrubSingleLine(p.accountId, homeDir) : "";
      const details: string[] = [];
      if (acc) details.push(acc);
      if (typeof p.tokens === "number" && Number.isFinite(p.tokens) && p.tokens >= 0) {
        details.push(`${Math.round(p.tokens)} tok`);
      }
      if (typeof p.durationMs === "number" && Number.isFinite(p.durationMs) && p.durationMs >= 0) {
        details.push(`${Math.round(p.durationMs)}ms`);
      }
      const suffix = details.length > 0 ? ` (${details.join(" · ")})` : "";
      lines.push(`  • ${id} [${status}] ${target}${suffix}`);
      if (p.excerpt) {
        const cleanExcerpt = truncateExcerpt(scrubSingleLine(p.excerpt, homeDir));
        if (cleanExcerpt) {
          lines.push(`    ${cleanExcerpt}`);
        }
      }
    }
  }

  return lines.join("\n");
}
