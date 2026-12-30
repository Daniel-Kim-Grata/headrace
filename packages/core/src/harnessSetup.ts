import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { redactPotentialSecrets } from "./hiveMemory.js";
import { redactLocalPathsInTelemetryText, scrubSensitiveTelemetryText } from "./liveTelemetry.js";

export type HarnessId = "antigravity" | "claude" | "codex" | "cursor" | "gemini";

export const ALL_HARNESS_IDS: readonly HarnessId[] = [
  "antigravity",
  "claude",
  "codex",
  "cursor",
  "gemini",
];

const VALID_HARNESS_SET: ReadonlySet<string> = new Set(ALL_HARNESS_IDS);
const MAX_CONFIG_FILE_BYTES = 8 * 1024 * 1024; // 8 MiB safety bound
const MAX_BIN_PATH_CHARS = 1024;
const CLAUDE_PROFILE_DIR_REGEX = /^\.claude-account[a-zA-Z0-9._-]*$/;
const FORBIDDEN_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const SECRET_KEY_REGEX =
  /(?:token|secret|password|passwd|credential|bearer|apikey|api.?key|authorization|cookie)|(?:^|[_-])(?:key|auth|pwd|session)(?:$|[_-])/i;
const SECRET_HEADER_KEY_REGEX =
  /(?:authorization|proxy-authorization|x-api-key|api-key|x-auth-token|x-headrace-admin-token|cookie|set-cookie|token|secret)/i;
const SECRET_ARG_FLAGS = new Set([
  "--auth-token",
  "--admin-token",
  "--token",
  "--api-key",
  "--bearer",
  "--secret",
  "--password",
  "--authorization",
]);
const HEADER_ARG_FLAGS = new Set(["--header", "--headers"]);
const URL_SCHEME_REGEX = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;
const URL_SECRET_QUERY_REGEX =
  /^(?:token|auth|auth_token|access_token|admin_token|api_key|apikey|key|secret|password|bearer|sig|signature)$/i;
const HEADRACE_TOKEN_EXACT_REGEX = /^hr(?:gw)?_[A-Za-z0-9_-]{8,}$/i;
const HEADRACE_TOKEN_INLINE_REGEX = /(?<![A-Za-z0-9_])hr(?:gw)?_[A-Za-z0-9_-]{8,}\b/gi;
const HEADRACE_TOKEN_TEST_REGEX = /(?<![A-Za-z0-9_])hr(?:gw)?_[A-Za-z0-9_-]{8,}\b/i;
const KNOWN_TOKEN_PREFIX_REGEX =
  /^(?:sk|pk|rk|hr|hrgw|tok|pat|key|sec|gh[pousr]|xox[baprs]|ya29)[_.-][A-Za-z0-9._~+/-]{8,}$/i;
const HEX_TOKEN_REGEX = /^[a-f0-9]{32,}$/i;
const STANDALONE_HEX_TOKEN_INLINE_REGEX = /(?<![A-Za-z0-9])[a-f0-9]{32,}(?![A-Za-z0-9])/gi;
const STANDALONE_HEX_TOKEN_TEST_REGEX = /(?<![A-Za-z0-9])[a-f0-9]{32,}(?![A-Za-z0-9])/i;
const BEARER_INLINE_REGEX = /\bBearer\s+\S{4,}/gi;
const OPAQUE_TOKEN_REGEX = /^[A-Za-z0-9._~+-]{32,}=*$/;
const RESERVED_NON_USERNAME_TOKENS = new Set([
  "antigravity",
  "claude",
  "codex",
  "cursor",
  "gemini",
  "headrace",
  "mcp",
  "config",
  "settings",
  "json",
  "toml",
  "admin",
  "allow",
  "live",
  "swarms",
  "home",
  "mode",
  "sse",
  "stdio",
  "redacted",
  "error",
  "invalid",
  "missing",
  "clean",
  "uninstalled",
  "readonly",
  "account",
  "backup",
]);

export type HarnessAuditStatus =
  | "configured_clean"
  | "configured_with_secret_leak"
  | "missing"
  | "uninstalled"
  | "invalid_config";

export interface HarnessAuditEntry {
  harness: HarnessId;
  profileLabel?: string;
  displayPath: string;
  absolutePath: string;
  installed: boolean;
  status: HarnessAuditStatus;
  command?: string;
  args?: string[];
  secretReasons: string[];
  error?: string;
}

export interface HarnessAuditReport {
  schemaVersion: 1;
  auditedAt: string;
  entries: HarnessAuditEntry[];
  summary: Record<HarnessAuditStatus, number>;
}

export interface SafeHarnessAuditReport {
  schemaVersion: 1;
  auditedAt: string;
  entries: Array<
    Omit<HarnessAuditEntry, "absolutePath" | "command"> & { binaryConfigured: boolean }
  >;
  summary: Record<HarnessAuditStatus, number>;
}

export interface ApplyHarnessSetupOptions {
  homeDir?: string;
  harnesses?: HarnessId[];
  /**
   * Optional allowlist of exact config file paths (normalized via `path.resolve`).
   * When provided, `applyHarnessSetup` ONLY visits resolved targets whose normalized
   * `absolutePath` is in this list; an empty array performs zero writes and returns empty results.
   */
  targetPaths?: readonly string[];
  /**
   * Optional allowlist of pre-apply audit statuses.
   * When provided, `applyHarnessSetup` ONLY visits resolved targets whose current audit
   * status matches one of these values.
   */
  onlyStatuses?: readonly HarnessAuditStatus[];
  binPath?: string;
  allowLiveSwarms?: boolean;
  allowAdmin?: boolean;
  includeClaudeProfiles?: boolean;
  dryRun?: boolean;
  nowMs?: number;
}

export interface ApplyHarnessSetupResult {
  dryRun: boolean;
  appliedAt: string;
  binPath: string;
  results: Array<{
    harness: HarnessId;
    displayPath: string;
    action: "would_update" | "updated" | "unchanged" | "skipped_uninstalled" | "error";
    backupPath?: string;
    statusBefore: HarnessAuditStatus;
    statusAfter: HarnessAuditStatus;
    error?: string;
  }>;
}

export class HarnessSetupValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HarnessSetupValidationError";
  }
}

export function isHarnessId(value: string): value is HarnessId {
  return VALID_HARNESS_SET.has(value);
}

function hasControlChars(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export function validateSetupBinPath(raw: string): string {
  if (typeof raw !== "string") {
    throw new HarnessSetupValidationError("Binary path must be a non-empty string.");
  }
  if (hasControlChars(raw)) {
    throw new HarnessSetupValidationError(
      "Binary path must not contain NUL, newline, or control characters.",
    );
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new HarnessSetupValidationError("Binary path must not be empty.");
  }
  if (trimmed.length > MAX_BIN_PATH_CHARS) {
    throw new HarnessSetupValidationError(
      `Binary path exceeds ${MAX_BIN_PATH_CHARS}-character limit.`,
    );
  }
  return trimmed;
}

export function resolveDefaultHeadraceBinPath(homeDir?: string): string {
  const resolvedHome = path.resolve(homeDir ?? os.homedir());
  const localBin = path.join(resolvedHome, ".local", "bin", "headrace");
  try {
    const st = fs.statSync(localBin);
    if (st.isFile()) {
      return localBin;
    }
  } catch {
    // Fall back to PATH lookup name.
  }
  return "headrace";
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isFilePathLike(value: string): boolean {
  return (
    value.startsWith("/") ||
    value.startsWith("~/") ||
    value.startsWith("./") ||
    value.startsWith("../") ||
    /^[A-Za-z]:[\\/]/.test(value)
  );
}

function isHeaderArgFlag(flag: string): boolean {
  return flag === "-H" || HEADER_ARG_FLAGS.has(flag.toLowerCase());
}

function isFileReferenceFlag(flagLower: string): boolean {
  return /[-_](?:file|path)$/i.test(flagLower);
}

function isUrlLike(value: string): boolean {
  return URL_SCHEME_REGEX.test(value);
}

function redactSetupSecrets(text: string): string {
  if (!text) return text;
  return redactPotentialSecrets(text)
    .replace(BEARER_INLINE_REGEX, "Bearer [REDACTED]")
    .replace(HEADRACE_TOKEN_INLINE_REGEX, "[REDACTED]")
    .replace(STANDALONE_HEX_TOKEN_INLINE_REGEX, "[REDACTED]");
}

function looksLikeSecretValue(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "[REDACTED]" || trimmed === "Bearer [REDACTED]") return false;
  if (/\bbearer\s+\S{4,}/i.test(trimmed)) return true;
  if (redactPotentialSecrets(trimmed) !== trimmed) return true;
  if (HEADRACE_TOKEN_EXACT_REGEX.test(trimmed) || HEADRACE_TOKEN_TEST_REGEX.test(trimmed)) {
    return true;
  }
  if (isFilePathLike(trimmed)) return false;
  if (HEX_TOKEN_REGEX.test(trimmed) || STANDALONE_HEX_TOKEN_TEST_REGEX.test(trimmed)) return true;
  if (trimmed.startsWith("--")) return false;
  if (KNOWN_TOKEN_PREFIX_REGEX.test(trimmed)) return true;
  if (
    OPAQUE_TOKEN_REGEX.test(trimmed) &&
    !trimmed.endsWith(".json") &&
    !trimmed.endsWith(".toml") &&
    !trimmed.endsWith(".js") &&
    !trimmed.endsWith(".ts") &&
    /[a-zA-Z]/.test(trimmed) &&
    /[0-9]/.test(trimmed)
  ) {
    return true;
  }
  return false;
}

function collectUrlSecretReasons(rawUrl: string): string[] {
  const reasons = new Set<string>();
  inspectUrlForSecrets(rawUrl, reasons);
  return [...reasons];
}

function sanitizeUrlForOutput(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return rawUrl;
  try {
    const parsed = new URL(trimmed);
    const authPrefix = parsed.username || parsed.password ? "[REDACTED]@" : "";
    const safePathname = redactSetupSecrets(parsed.pathname);
    const queryPairs: string[] = [];
    for (const [k, v] of parsed.searchParams.entries()) {
      const isSecretParam =
        v === "[REDACTED]" ||
        (v.trim().length > 0 &&
          (URL_SECRET_QUERY_REGEX.test(k) ||
            SECRET_KEY_REGEX.test(k) ||
            looksLikeSecretValue(v) ||
            redactSetupSecrets(v) !== v));
      const safeKey = encodeURIComponent(k);
      queryPairs.push(
        isSecretParam ? `${safeKey}=[REDACTED]` : `${safeKey}=${encodeURIComponent(v)}`,
      );
    }
    const safeSearch = queryPairs.length > 0 ? `?${queryPairs.join("&")}` : "";
    let safeHash = "";
    if (parsed.hash.length > 1) {
      const hashBody = parsed.hash.slice(1);
      if (hashBody === "[REDACTED]") {
        safeHash = "#[REDACTED]";
      } else if (hashBody.includes("=")) {
        const hashParams = new URLSearchParams(hashBody);
        const hashPairs: string[] = [];
        for (const [k, v] of hashParams.entries()) {
          const isSecretParam =
            v === "[REDACTED]" ||
            (v.trim().length > 0 &&
              (URL_SECRET_QUERY_REGEX.test(k) ||
                SECRET_KEY_REGEX.test(k) ||
                looksLikeSecretValue(v) ||
                redactSetupSecrets(v) !== v));
          hashPairs.push(
            isSecretParam
              ? `${encodeURIComponent(k)}=[REDACTED]`
              : `${encodeURIComponent(k)}=${encodeURIComponent(v)}`,
          );
        }
        safeHash = `#${hashPairs.join("&")}`;
      } else if (looksLikeSecretValue(hashBody) || redactSetupSecrets(hashBody) !== hashBody) {
        safeHash = "#[REDACTED]";
      } else {
        safeHash = parsed.hash;
      }
    }
    return redactSetupSecrets(
      `${parsed.protocol}//${authPrefix}${parsed.host}${safePathname}${safeSearch}${safeHash}`,
    );
  } catch {
    let safe = trimmed.replace(/^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)[^/\s@]+@/, "$1[REDACTED]@");
    const qIdx = safe.indexOf("?");
    if (qIdx >= 0) {
      const base = safe.slice(0, qIdx);
      const rest = safe.slice(qIdx + 1);
      const hashIdx = rest.indexOf("#");
      const queryStr = hashIdx >= 0 ? rest.slice(0, hashIdx) : rest;
      const scrubbedPairs = queryStr.split("&").map((pair) => {
        const eq = pair.indexOf("=");
        if (eq <= 0) return redactSetupSecrets(pair);
        const k = pair.slice(0, eq);
        const v = pair.slice(eq + 1);
        if (
          v === "[REDACTED]" ||
          (v.trim().length > 0 &&
            (URL_SECRET_QUERY_REGEX.test(k.trim()) ||
              SECRET_KEY_REGEX.test(k.trim()) ||
              looksLikeSecretValue(v) ||
              redactSetupSecrets(v) !== v))
        ) {
          return `${k}=[REDACTED]`;
        }
        return `${k}=${redactSetupSecrets(v)}`;
      });
      safe = `${base}?${scrubbedPairs.join("&")}${hashIdx >= 0 ? "#[REDACTED]" : ""}`;
    }
    return redactSetupSecrets(safe);
  }
}

function isStandaloneSecretHeaderLine(arg: string): boolean {
  const colonIdx = arg.indexOf(":");
  if (colonIdx <= 0) return false;
  const eqIdx = arg.indexOf("=");
  if (eqIdx > 0 && eqIdx < colonIdx) return false;
  return hasSecretHeaderText(arg);
}

function sanitizeArgsForOutput(args: readonly string[] | undefined): string[] | undefined {
  if (!args) return undefined;
  const out: string[] = [];
  let redactNext: "strict" | "heuristic" | null = null;
  for (const arg of args) {
    const trimmed = arg.trim();
    const lower = trimmed.toLowerCase();

    if (redactNext === "strict") {
      out.push("[REDACTED]");
      redactNext = null;
      continue;
    }

    if (redactNext === "heuristic") {
      if (
        trimmed.startsWith("-") &&
        !looksLikeSecretValue(arg) &&
        !hasSecretHeaderText(arg) &&
        collectUrlSecretReasons(arg).length === 0
      ) {
        // Previous flag was a boolean flag (e.g. --require-auth, --enable-auth, --no-auth).
        // Clear redactNext and fall through so the following flag is inspected normally.
        redactNext = null;
      } else {
        out.push("[REDACTED]");
        redactNext = null;
        continue;
      }
    }

    // 1. Standalone URL-shaped args (must precede '=' splitting because URLs contain '?k=v')
    if (isUrlLike(trimmed)) {
      out.push(sanitizeUrlForOutput(arg));
      continue;
    }

    // 1b. Standalone secret header lines (must precede '=' splitting for base64 '==' or Cookie 'k=v')
    if (isStandaloneSecretHeaderLine(trimmed)) {
      out.push("[REDACTED]");
      continue;
    }

    // 2. '='-delimited args (KEY=VAL and --flag=VAL)
    const eqIdx = arg.indexOf("=");
    if (eqIdx > 0) {
      const flagName = arg.slice(0, eqIdx);
      const flagTrimmed = flagName.trim();
      const flagLower = flagTrimmed.toLowerCase();
      const flagVal = arg.slice(eqIdx + 1);
      const urlHasSecrets =
        isUrlLike(flagVal.trim()) && collectUrlSecretReasons(flagVal.trim()).length > 0;
      if (
        SECRET_ARG_FLAGS.has(flagLower) ||
        isHeaderArgFlag(flagTrimmed) ||
        SECRET_KEY_REGEX.test(flagTrimmed) ||
        looksLikeSecretValue(flagVal) ||
        hasSecretHeaderText(flagVal) ||
        urlHasSecrets
      ) {
        out.push(`${redactSetupSecrets(flagName)}=[REDACTED]`);
        continue;
      }
      out.push(`${redactSetupSecrets(flagName)}=${redactSetupSecrets(flagVal)}`);
      continue;
    }

    // 3. Space-separated --flag <val> pairs
    if (SECRET_ARG_FLAGS.has(lower) || isHeaderArgFlag(trimmed)) {
      out.push(redactSetupSecrets(arg));
      redactNext = "strict";
      continue;
    }
    if (trimmed.startsWith("-") && SECRET_KEY_REGEX.test(trimmed)) {
      out.push(redactSetupSecrets(arg));
      redactNext = "heuristic";
      continue;
    }

    // 4. Bare secret-shaped or secret-header-shaped args
    if (looksLikeSecretValue(arg) || hasSecretHeaderText(arg)) {
      out.push("[REDACTED]");
      continue;
    }
    out.push(redactSetupSecrets(arg));
  }
  return out;
}

function hasSecretHeaderText(headerLine: string): boolean {
  const colonIdx = headerLine.indexOf(":");
  if (colonIdx > 0) {
    const name = headerLine.slice(0, colonIdx).trim();
    const val = headerLine.slice(colonIdx + 1).trim();
    if (SECRET_HEADER_KEY_REGEX.test(name) && val.length > 0) return true;
    if (looksLikeSecretValue(val)) return true;
  }
  return looksLikeSecretValue(headerLine);
}

function inspectUrlForSecrets(rawUrl: string, reasons: Set<string>): void {
  const trimmed = rawUrl.trim();
  if (!trimmed) return;
  try {
    const parsed = new URL(trimmed);
    if (parsed.username || parsed.password) {
      reasons.add("url_userinfo_secret");
    }
    for (const [k, v] of parsed.searchParams.entries()) {
      if (!v.trim()) continue;
      if (URL_SECRET_QUERY_REGEX.test(k) || SECRET_KEY_REGEX.test(k)) {
        reasons.add("url_query_secret");
      } else if (looksLikeSecretValue(v)) {
        reasons.add("url_query_secret");
      }
    }
    if (parsed.hash.length > 1) {
      const hashBody = parsed.hash.slice(1);
      if (hashBody.includes("=")) {
        const hashParams = new URLSearchParams(hashBody);
        for (const [k, v] of hashParams.entries()) {
          if (!v.trim()) continue;
          if (
            URL_SECRET_QUERY_REGEX.test(k) ||
            SECRET_KEY_REGEX.test(k) ||
            looksLikeSecretValue(v)
          ) {
            reasons.add("url_query_secret");
          }
        }
      } else if (looksLikeSecretValue(hashBody)) {
        reasons.add("url_query_secret");
      }
    }
    if (redactSetupSecrets(parsed.pathname) !== parsed.pathname) {
      reasons.add("url_query_secret");
    }
  } catch {
    // Non-standard URL syntax; check for embedded userinfo, query secrets, or inline secret tokens.
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/\s@]+@/.test(trimmed)) {
      reasons.add("url_userinfo_secret");
    }
    const qIdx = trimmed.indexOf("?");
    if (qIdx >= 0) {
      const queryPart = trimmed.slice(qIdx + 1).split("#")[0] ?? "";
      for (const pair of queryPart.split("&")) {
        const eq = pair.indexOf("=");
        if (eq <= 0) continue;
        const k = pair.slice(0, eq).trim();
        const v = pair.slice(eq + 1).trim();
        if (!v) continue;
        if (URL_SECRET_QUERY_REGEX.test(k) || SECRET_KEY_REGEX.test(k) || looksLikeSecretValue(v)) {
          reasons.add("url_query_secret");
        }
      }
    }
    if (redactSetupSecrets(trimmed) !== trimmed) {
      reasons.add("url_userinfo_secret");
    }
  }
}

const MAX_INSPECT_DEPTH = 8;

function scalarToTrimmedString(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return "";
}

function inspectEnvArrayForSecrets(
  arr: readonly unknown[],
  reasons: Set<string>,
  depth: number,
  parentKeyIsSecret: boolean,
): boolean {
  if (depth > MAX_INSPECT_DEPTH) return false;
  let flagged = false;
  const stringItems: string[] = [];
  for (const item of arr) {
    if (isPlainObject(item)) {
      if (inspectEnvMapForSecrets(item, reasons, false, depth + 1, parentKeyIsSecret)) {
        flagged = true;
      }
      continue;
    }
    if (Array.isArray(item)) {
      if (inspectEnvArrayForSecrets(item, reasons, depth + 1, parentKeyIsSecret)) {
        flagged = true;
      }
      continue;
    }
    if (typeof item === "string") {
      stringItems.push(item);
    }
    const strVal = scalarToTrimmedString(item);
    if (!strVal) continue;
    if (parentKeyIsSecret && typeof item === "string") {
      reasons.add("env_secret_key");
      flagged = true;
    } else if (isUrlLike(strVal)) {
      const urlReasons = collectUrlSecretReasons(strVal);
      if (urlReasons.length > 0) {
        for (const r of urlReasons) reasons.add(r);
        flagged = true;
      }
    } else if (looksLikeSecretValue(strVal) || hasSecretHeaderText(strVal)) {
      reasons.add("env_secret_value");
      flagged = true;
    }
  }
  if (stringItems.length > 0) {
    const argReasons = new Set<string>();
    inspectArgsForSecrets(stringItems, argReasons);
    if (argReasons.size > 0) {
      for (const r of argReasons) reasons.add(r);
      flagged = true;
    }
  }
  return flagged;
}

function inspectEnvMapForSecrets(
  envMap: Record<string, unknown>,
  reasons: Set<string>,
  fromTomlSubtable: boolean,
  depth = 0,
  parentKeyIsSecret = false,
): boolean {
  if (depth > MAX_INSPECT_DEPTH) return false;
  let flaggedInMap = false;
  for (const k of Object.keys(envMap)) {
    if (FORBIDDEN_OBJECT_KEYS.has(k)) continue;
    const v = envMap[k];
    const keyIsSecret = parentKeyIsSecret || SECRET_KEY_REGEX.test(k);
    if (isPlainObject(v)) {
      if (inspectEnvMapForSecrets(v, reasons, false, depth + 1, keyIsSecret)) {
        flaggedInMap = true;
      }
      continue;
    }
    if (Array.isArray(v)) {
      if (inspectEnvArrayForSecrets(v, reasons, depth + 1, keyIsSecret)) {
        flaggedInMap = true;
      }
      continue;
    }
    const strVal = scalarToTrimmedString(v);
    if (!strVal) continue;
    if (SECRET_KEY_REGEX.test(k)) {
      reasons.add("env_secret_key");
      flaggedInMap = true;
    } else if (parentKeyIsSecret && typeof v === "string") {
      reasons.add("env_secret_key");
      flaggedInMap = true;
    } else if (isUrlLike(strVal)) {
      const urlReasons = collectUrlSecretReasons(strVal);
      if (urlReasons.length > 0) {
        for (const r of urlReasons) reasons.add(r);
        flaggedInMap = true;
      }
    } else if (looksLikeSecretValue(strVal) || hasSecretHeaderText(strVal)) {
      reasons.add("env_secret_value");
      flaggedInMap = true;
    }
  }
  if (fromTomlSubtable && flaggedInMap) {
    reasons.add("toml_env_subtable");
  }
  return flaggedInMap;
}

function inspectHeadersArrayForSecrets(
  arr: readonly unknown[],
  reasons: Set<string>,
  depth: number,
  parentKeyIsSecret: boolean,
): boolean {
  if (depth > MAX_INSPECT_DEPTH) return false;
  let flagged = false;
  for (const item of arr) {
    if (isPlainObject(item)) {
      if (inspectHeadersMapForSecrets(item, reasons, false, depth + 1, parentKeyIsSecret)) {
        flagged = true;
      }
      continue;
    }
    if (Array.isArray(item)) {
      if (inspectHeadersArrayForSecrets(item, reasons, depth + 1, parentKeyIsSecret)) {
        flagged = true;
      }
      continue;
    }
    const strVal = scalarToTrimmedString(item);
    if (!strVal) continue;
    if (parentKeyIsSecret && typeof item === "string") {
      reasons.add("headers_secret");
      flagged = true;
    } else if (isUrlLike(strVal)) {
      const urlReasons = collectUrlSecretReasons(strVal);
      if (urlReasons.length > 0) {
        for (const r of urlReasons) reasons.add(r);
        flagged = true;
      }
    } else if (looksLikeSecretValue(strVal) || hasSecretHeaderText(strVal)) {
      reasons.add("headers_secret");
      flagged = true;
    }
  }
  return flagged;
}

function inspectHeadersMapForSecrets(
  headersMap: Record<string, unknown>,
  reasons: Set<string>,
  fromTomlSubtable: boolean,
  depth = 0,
  parentKeyIsSecret = false,
): boolean {
  if (depth > MAX_INSPECT_DEPTH) return false;
  let flaggedInMap = false;
  for (const k of Object.keys(headersMap)) {
    if (FORBIDDEN_OBJECT_KEYS.has(k)) continue;
    const v = headersMap[k];
    const keyIsSecret = parentKeyIsSecret || SECRET_HEADER_KEY_REGEX.test(k);
    if (isPlainObject(v)) {
      if (inspectHeadersMapForSecrets(v, reasons, false, depth + 1, keyIsSecret)) {
        flaggedInMap = true;
      }
      continue;
    }
    if (Array.isArray(v)) {
      if (inspectHeadersArrayForSecrets(v, reasons, depth + 1, keyIsSecret)) {
        flaggedInMap = true;
      }
      continue;
    }
    const strVal = scalarToTrimmedString(v);
    if (!strVal) continue;
    if (SECRET_HEADER_KEY_REGEX.test(k)) {
      reasons.add("headers_secret");
      flaggedInMap = true;
    } else if (parentKeyIsSecret && typeof v === "string") {
      reasons.add("headers_secret");
      flaggedInMap = true;
    } else if (isUrlLike(strVal)) {
      const urlReasons = collectUrlSecretReasons(strVal);
      if (urlReasons.length > 0) {
        for (const r of urlReasons) reasons.add(r);
        flaggedInMap = true;
      }
    } else if (looksLikeSecretValue(strVal) || hasSecretHeaderText(strVal)) {
      reasons.add("headers_secret");
      flaggedInMap = true;
    }
  }
  if (fromTomlSubtable && flaggedInMap) {
    reasons.add("toml_http_headers_subtable");
  }
  return flaggedInMap;
}

function inspectArgsForSecrets(args: readonly string[], reasons: Set<string>): void {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    const trimmed = arg.trim();
    if (!trimmed) continue;
    const lower = trimmed.toLowerCase();

    // 1. Standalone URL-shaped arg (must precede '=' splitting because URLs contain '?k=v')
    if (isUrlLike(trimmed)) {
      inspectUrlForSecrets(trimmed, reasons);
      continue;
    }

    // 1b. Standalone secret header line (must precede '=' splitting for base64 '==' or Cookie 'k=v')
    if (isStandaloneSecretHeaderLine(trimmed)) {
      reasons.add("inline_header_arg");
      continue;
    }

    // 2. '='-delimited args (KEY=VAL and --flag=VAL)
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx > 0) {
      const flagName = trimmed.slice(0, eqIdx).trim();
      const flagLower = flagName.toLowerCase();
      const flagVal = trimmed.slice(eqIdx + 1).trim();
      if (SECRET_ARG_FLAGS.has(flagLower) && flagVal.length > 0) {
        reasons.add("inline_token_arg");
        continue;
      }
      if (isHeaderArgFlag(flagName) && hasSecretHeaderText(flagVal)) {
        reasons.add("inline_header_arg");
        continue;
      }
      if (
        SECRET_KEY_REGEX.test(flagName) &&
        !isFileReferenceFlag(flagLower) &&
        flagVal.length > 0
      ) {
        reasons.add("inline_token_arg");
        continue;
      }
      if (flagVal.length > 0 && isUrlLike(flagVal)) {
        inspectUrlForSecrets(flagVal, reasons);
        continue;
      }
      if (flagVal.length > 0 && (looksLikeSecretValue(flagVal) || hasSecretHeaderText(flagVal))) {
        reasons.add("inline_token_arg");
        continue;
      }
    }

    // 3. Space-separated --flag <val> pairs
    if (SECRET_ARG_FLAGS.has(lower)) {
      const next = args[i + 1];
      if (next !== undefined && next.trim().length > 0) {
        reasons.add("inline_token_arg");
        i += 1;
        continue;
      }
    }

    if (isHeaderArgFlag(trimmed)) {
      const next = args[i + 1];
      if (next !== undefined && hasSecretHeaderText(next)) {
        reasons.add("inline_header_arg");
        i += 1;
        continue;
      }
    }

    if (trimmed.startsWith("-") && SECRET_KEY_REGEX.test(trimmed) && !isFileReferenceFlag(lower)) {
      const next = args[i + 1];
      if (
        next !== undefined &&
        next.trim().length > 0 &&
        (!next.trim().startsWith("-") || looksLikeSecretValue(next))
      ) {
        reasons.add("inline_token_arg");
        i += 1;
        continue;
      }
    }

    // 4. Bare bearer, secret-shaped, or secret-header-shaped arg
    if (/\bbearer\s+\S{4,}/i.test(trimmed)) {
      reasons.add("inline_bearer_arg");
      continue;
    }
    if (looksLikeSecretValue(trimmed)) {
      reasons.add("inline_token_arg");
      continue;
    }
    if (hasSecretHeaderText(trimmed)) {
      reasons.add("inline_header_arg");
    }
  }
}

function inspectHeadraceJsonEntry(entry: Record<string, unknown>): {
  command?: string;
  args?: string[];
  hasEndpoint: boolean;
  secretReasons: string[];
} {
  const reasons = new Set<string>();

  let command: string | undefined;
  if (typeof entry.command === "string" && entry.command.trim()) {
    const trimmed = entry.command.trim();
    if (looksLikeSecretValue(trimmed)) {
      reasons.add("command_secret");
      command = "[REDACTED]";
    } else {
      command = trimmed;
    }
  }

  let rawArgs: string[] | undefined;
  if (Array.isArray(entry.args)) {
    rawArgs = entry.args.filter((item): item is string => typeof item === "string");
    inspectArgsForSecrets(rawArgs, reasons);
  } else if (typeof entry.args === "string" && entry.args.trim()) {
    inspectArgsForSecrets([entry.args], reasons);
  }

  if (isPlainObject(entry.env)) {
    inspectEnvMapForSecrets(entry.env, reasons, false);
  }

  for (const headerField of ["headers", "http_headers", "httpHeaders"]) {
    const headerVal = entry[headerField];
    if (isPlainObject(headerVal)) {
      inspectHeadersMapForSecrets(headerVal, reasons, false);
    }
  }

  let hasUrl = false;
  for (const urlField of ["url", "serverUrl", "httpUrl", "sseUrl"]) {
    const urlVal = entry[urlField];
    if (typeof urlVal === "string" && urlVal.trim()) {
      hasUrl = true;
      inspectUrlForSecrets(urlVal, reasons);
    }
  }

  // Catch direct top-level token/secret keys placed directly on the server object.
  for (const [k, v] of Object.entries(entry)) {
    if (
      FORBIDDEN_OBJECT_KEYS.has(k) ||
      k === "command" ||
      k === "args" ||
      k === "env" ||
      k === "headers" ||
      k === "http_headers" ||
      k === "httpHeaders" ||
      k === "url" ||
      k === "serverUrl" ||
      k === "httpUrl" ||
      k === "sseUrl" ||
      k === "type" ||
      k === "disabled" ||
      k === "transport"
    ) {
      continue;
    }
    if (typeof v === "string" && v.trim()) {
      if (isUrlLike(v.trim())) {
        inspectUrlForSecrets(v.trim(), reasons);
      } else if (SECRET_KEY_REGEX.test(k) || looksLikeSecretValue(v) || hasSecretHeaderText(v)) {
        reasons.add("inline_secret_field");
      }
    } else if (isPlainObject(v)) {
      inspectEnvMapForSecrets(v, reasons, false, 0, SECRET_KEY_REGEX.test(k));
    } else if (Array.isArray(v)) {
      inspectEnvArrayForSecrets(v, reasons, 0, SECRET_KEY_REGEX.test(k));
    }
  }

  return {
    command,
    args: sanitizeArgsForOutput(rawArgs),
    hasEndpoint: Boolean(command || hasUrl),
    secretReasons: [...reasons].sort(),
  };
}

// ============================================================================
// Filesystem & Symlink Safety Helpers (strictly scoped inside homeDir)
// ============================================================================

type SafePathInspection =
  | { ok: true; exists: false; parentExists: boolean }
  | { ok: true; exists: true; parentExists: true; size: number }
  | { ok: false; error: string; installed: boolean };

function inspectSafePathInsideHome(targetPath: string, resolvedHome: string): SafePathInspection {
  const normalizedTarget = path.resolve(targetPath);
  const rel = path.relative(resolvedHome, normalizedTarget);
  if (!rel || rel === "." || rel.startsWith("..") || path.isAbsolute(rel)) {
    return { ok: false, error: "Config path escapes home directory.", installed: true };
  }

  try {
    const homeSt = fs.lstatSync(resolvedHome);
    if (homeSt.isSymbolicLink()) {
      return { ok: false, error: "Refusing symlinked home directory.", installed: true };
    }
    if (!homeSt.isDirectory()) {
      return { ok: false, error: "Home path is not a directory.", installed: true };
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { ok: true, exists: false, parentExists: false };
    }
    return {
      ok: false,
      error: `Unable to inspect home directory: ${(err as Error).message}`,
      installed: true,
    };
  }

  const segments = rel.split(path.sep);
  let cursor = resolvedHome;
  for (let i = 0; i < segments.length - 1; i += 1) {
    const seg = segments[i];
    if (!seg) continue;
    cursor = path.join(cursor, seg);
    try {
      const st = fs.lstatSync(cursor);
      if (st.isSymbolicLink()) {
        return {
          ok: false,
          error: `Refusing symlinked parent directory '${seg}'.`,
          installed: true,
        };
      }
      if (!st.isDirectory()) {
        return {
          ok: false,
          error: `Expected directory at '${seg}', found non-directory.`,
          installed: true,
        };
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return { ok: true, exists: false, parentExists: false };
      }
      return {
        ok: false,
        error: `Unable to inspect parent directory: ${(err as Error).message}`,
        installed: true,
      };
    }
  }

  try {
    const st = fs.lstatSync(normalizedTarget);
    if (st.isSymbolicLink()) {
      return { ok: false, error: "Refusing symlinked config file.", installed: true };
    }
    if (!st.isFile()) {
      return { ok: false, error: "Refusing non-regular config file.", installed: true };
    }
    if (st.size > MAX_CONFIG_FILE_BYTES) {
      return {
        ok: false,
        error: `Config file exceeds ${MAX_CONFIG_FILE_BYTES} byte safety limit.`,
        installed: true,
      };
    }
    return { ok: true, exists: true, parentExists: true, size: st.size };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { ok: true, exists: false, parentExists: true };
    }
    return {
      ok: false,
      error: `Unable to inspect config file: ${(err as Error).message}`,
      installed: true,
    };
  }
}

type SafeDirCheck = { state: "dir" } | { state: "absent" } | { state: "invalid"; error: string };

function inspectSafeDirInsideHome(dirPath: string, resolvedHome: string): SafeDirCheck {
  const normalized = path.resolve(dirPath);
  const rel = path.relative(resolvedHome, normalized);
  if (!rel || rel === "." || rel.startsWith("..") || path.isAbsolute(rel)) {
    return { state: "invalid", error: "Directory path escapes home directory." };
  }

  try {
    const homeSt = fs.lstatSync(resolvedHome);
    if (homeSt.isSymbolicLink() || !homeSt.isDirectory()) {
      return { state: "invalid", error: "Refusing unsafe or symlinked home directory." };
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { state: "absent" };
    }
    return {
      state: "invalid",
      error: `Unable to inspect home directory: ${(err as Error).message}`,
    };
  }

  const segments = rel.split(path.sep);
  let cursor = resolvedHome;
  for (const seg of segments) {
    if (!seg) continue;
    cursor = path.join(cursor, seg);
    try {
      const st = fs.lstatSync(cursor);
      if (st.isSymbolicLink()) {
        return { state: "invalid", error: `Refusing symlinked directory '${seg}'.` };
      }
      if (!st.isDirectory()) {
        return { state: "invalid", error: `Expected directory at '${seg}', found non-directory.` };
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return { state: "absent" };
      }
      return { state: "invalid", error: `Unable to inspect directory: ${(err as Error).message}` };
    }
  }
  return { state: "dir" };
}

function readRegularFileBoundedNoFollow(
  filePath: string,
  resolvedHome: string,
): { ok: true; text: string; rawBytes: Buffer } | { ok: false; error: string } {
  const check = inspectSafePathInsideHome(filePath, resolvedHome);
  if (!check.ok) {
    return { ok: false, error: check.error };
  }
  if (!check.exists) {
    return { ok: false, error: "Config file does not exist." };
  }

  const flags =
    fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
  let fd: number;
  try {
    fd = fs.openSync(filePath, flags);
  } catch (err) {
    return {
      ok: false,
      error: `Refusing unreadable or symlinked config file: ${(err as Error).message}`,
    };
  }

  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) {
      return { ok: false, error: "Refusing non-regular config file." };
    }
    if (st.size > MAX_CONFIG_FILE_BYTES) {
      return {
        ok: false,
        error: `Config file exceeds ${MAX_CONFIG_FILE_BYTES} byte safety limit.`,
      };
    }
    const buf = Buffer.alloc(st.size);
    let offset = 0;
    while (offset < st.size) {
      const n = fs.readSync(fd, buf, offset, st.size - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    const slice = buf.subarray(0, offset);
    return { ok: true, text: slice.toString("utf8"), rawBytes: slice };
  } finally {
    fs.closeSync(fd);
  }
}

function writePrivateBackup(targetPath: string, rawBytes: Buffer, epochSec: number): string {
  const flags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    fs.constants.O_EXCL |
    (fs.constants.O_NOFOLLOW ?? 0);

  for (let attempt = 0; attempt < 100; attempt += 1) {
    const suffix = attempt === 0 ? `${epochSec}` : `${epochSec}.${attempt}`;
    const candidate = `${targetPath}.bak.${suffix}`;
    let fd: number | undefined;
    try {
      fd = fs.openSync(candidate, flags, 0o600);
      try {
        fs.fchmodSync(fd, 0o600);
      } catch {
        // Ignore on filesystems without POSIX fchmod.
      }
      if (rawBytes.length > 0) {
        fs.writeSync(fd, rawBytes, 0, rawBytes.length, 0);
      }
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = undefined;
      return candidate;
    } catch (err) {
      if (fd !== undefined) {
        try {
          fs.closeSync(fd);
        } catch {
          // Ignore close error.
        }
      }
      if ((err as NodeJS.ErrnoException).code === "EEXIST") {
        continue;
      }
      throw err;
    }
  }
  throw new Error("Unable to allocate unique backup filename.");
}

function writeTextAtomicPrivate(targetPath: string, content: string, resolvedHome: string): void {
  const check = inspectSafePathInsideHome(targetPath, resolvedHome);
  if (!check.ok) {
    throw new Error(check.error);
  }
  if (!check.parentExists) {
    throw new Error("Target parent directory does not exist.");
  }

  const tmpPath = `${targetPath}.tmp.${process.pid}.${randomUUID()}`;
  const flags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    fs.constants.O_EXCL |
    (fs.constants.O_NOFOLLOW ?? 0);
  const bytes = Buffer.from(content, "utf8");

  let fd: number | undefined;
  try {
    fd = fs.openSync(tmpPath, flags, 0o600);
    try {
      fs.fchmodSync(fd, 0o600);
    } catch {
      // Ignore on filesystems without POSIX fchmod.
    }
    if (bytes.length > 0) {
      fs.writeSync(fd, bytes, 0, bytes.length, 0);
    }
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;

    // Re-verify target is still not a symlink immediately prior to atomic rename.
    const preRenameCheck = inspectSafePathInsideHome(targetPath, resolvedHome);
    if (!preRenameCheck.ok) {
      throw new Error(preRenameCheck.error);
    }

    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close error during cleanup.
      }
    }
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup error if temp file was not created.
    }
    throw err;
  }
}

// ============================================================================
// Surgical Codex TOML Parser & Updater
// ============================================================================

interface TomlLineRecord {
  text: string;
  eol: string;
}

interface TomlScannerState {
  multilineDelim: '"""' | "'''" | null;
  arrayDepth: number;
  inlineTableDepth: number;
}

interface TomlAssignment {
  keyPath: string[];
  rawValue: string;
  startLine: number;
  endLine: number;
}

interface TomlSection {
  path: string[];
  isArrayTable: boolean;
  headerLine: number;
  endLine: number; // exclusive
  assignments: TomlAssignment[];
}

interface ParsedTomlDocument {
  lines: TomlLineRecord[];
  defaultEol: string;
  topLevelAssignments: TomlAssignment[];
  sections: TomlSection[];
}

function splitLinesPreservingEol(content: string): {
  lines: TomlLineRecord[];
  defaultEol: string;
} {
  const lines: TomlLineRecord[] = [];
  let crlfCount = 0;
  let lfCount = 0;
  let start = 0;

  for (let i = 0; i < content.length; i += 1) {
    const ch = content[i];
    if (ch === "\r" && content[i + 1] === "\n") {
      lines.push({ text: content.slice(start, i), eol: "\r\n" });
      crlfCount += 1;
      i += 1;
      start = i + 1;
    } else if (ch === "\n") {
      lines.push({ text: content.slice(start, i), eol: "\n" });
      lfCount += 1;
      start = i + 1;
    }
  }
  if (start < content.length) {
    lines.push({ text: content.slice(start), eol: "" });
  }
  const defaultEol = crlfCount > 0 && lfCount === 0 ? "\r\n" : "\n";
  return { lines, defaultEol };
}

function unescapeTomlBasicString(
  raw: string,
  multiline = false,
): { ok: true; value: string } | { ok: false; error: string } {
  let out = "";
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch !== "\\") {
      out += ch;
      continue;
    }
    i += 1;
    if (i >= raw.length) {
      return { ok: false, error: "Dangling escape in TOML string." };
    }
    const esc = raw[i];
    if (multiline && (esc === " " || esc === "\t" || esc === "\r" || esc === "\n")) {
      let cur = i;
      while (cur < raw.length && (raw[cur] === " " || raw[cur] === "\t")) cur += 1;
      if (raw[cur] === "\r" && raw[cur + 1] === "\n") {
        cur += 2;
      } else if (raw[cur] === "\n") {
        cur += 1;
      } else {
        return { ok: false, error: `Invalid TOML escape '\\${esc}'.` };
      }
      while (
        cur < raw.length &&
        (raw[cur] === " " || raw[cur] === "\t" || raw[cur] === "\r" || raw[cur] === "\n")
      ) {
        cur += 1;
      }
      i = cur - 1;
      continue;
    }
    switch (esc) {
      case '"':
        out += '"';
        break;
      case "\\":
        out += "\\";
        break;
      case "b":
        out += "\b";
        break;
      case "f":
        out += "\f";
        break;
      case "n":
        out += "\n";
        break;
      case "r":
        out += "\r";
        break;
      case "t":
        out += "\t";
        break;
      case "u": {
        const hex = raw.slice(i + 1, i + 5);
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
          return { ok: false, error: "Invalid \\u escape in TOML string." };
        }
        out += String.fromCodePoint(Number.parseInt(hex, 16));
        i += 4;
        break;
      }
      case "U": {
        const hex = raw.slice(i + 1, i + 9);
        if (!/^[0-9a-fA-F]{8}$/.test(hex)) {
          return { ok: false, error: "Invalid \\U escape in TOML string." };
        }
        const cp = Number.parseInt(hex, 16);
        if (cp > 0x10ffff) {
          return { ok: false, error: "Out-of-range \\U escape in TOML string." };
        }
        out += String.fromCodePoint(cp);
        i += 8;
        break;
      }
      default:
        return { ok: false, error: `Invalid TOML escape '\\${esc}'.` };
    }
  }
  return { ok: true, value: out };
}

function formatTomlBasicString(value: string): string {
  let out = '"';
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i];
    const code = value.charCodeAt(i);
    if (ch === "\\") {
      out += "\\\\";
    } else if (ch === '"') {
      out += '\\"';
    } else if (code <= 0x1f || code === 0x7f) {
      throw new HarnessSetupValidationError(
        "TOML string value must not contain control characters.",
      );
    } else {
      out += ch;
    }
  }
  out += '"';
  return out;
}

function parseTomlDottedKey(
  src: string,
  startIdx: number,
  stopChar: string,
): { ok: true; segments: string[]; endIdx: number } | { ok: false; error: string } {
  const segments: string[] = [];
  let i = startIdx;

  while (i < src.length) {
    while (i < src.length && (src[i] === " " || src[i] === "\t")) i += 1;
    if (i >= src.length) {
      return { ok: false, error: "Unexpected end of TOML key." };
    }

    const ch = src[i];
    if (ch === '"') {
      i += 1;
      let raw = "";
      let closed = false;
      while (i < src.length) {
        const c = src[i];
        if (c === "\\" && i + 1 < src.length) {
          raw += `\\${src[i + 1]}`;
          i += 2;
          continue;
        }
        if (c === '"') {
          closed = true;
          i += 1;
          break;
        }
        raw += c;
        i += 1;
      }
      if (!closed) {
        return { ok: false, error: "Unterminated quoted TOML key." };
      }
      const unesc = unescapeTomlBasicString(raw);
      if (!unesc.ok) return unesc;
      segments.push(unesc.value);
    } else if (ch === "'") {
      i += 1;
      const startLit = i;
      while (i < src.length && src[i] !== "'") i += 1;
      if (i >= src.length) {
        return { ok: false, error: "Unterminated literal TOML key." };
      }
      segments.push(src.slice(startLit, i));
      i += 1;
    } else {
      const startBare = i;
      while (i < src.length && /[A-Za-z0-9_-]/.test(src[i] ?? "")) i += 1;
      if (i === startBare) {
        return { ok: false, error: `Invalid character '${ch}' in TOML key.` };
      }
      segments.push(src.slice(startBare, i));
    }

    while (i < src.length && (src[i] === " " || src[i] === "\t")) i += 1;
    if (src[i] === ".") {
      i += 1;
      continue;
    }
    if (src[i] === stopChar) {
      return { ok: true, segments, endIdx: i };
    }
    return { ok: false, error: `Expected '${stopChar}' after TOML key.` };
  }

  return { ok: false, error: `Missing '${stopChar}' after TOML key.` };
}

function scanTomlValueChunk(
  chunk: string,
  initial: TomlScannerState,
): { ok: true; state: TomlScannerState } | { ok: false; error: string } {
  const state: TomlScannerState = { ...initial };
  let i = 0;

  while (i < chunk.length) {
    if (state.multilineDelim === '"""') {
      if (chunk[i] === "\\") {
        i += 2;
        continue;
      }
      if (chunk.startsWith('"""', i)) {
        let run = 0;
        while (chunk[i + run] === '"') run += 1;
        if (run > 5) {
          return { ok: false, error: "Too many consecutive quotes in TOML multiline string." };
        }
        state.multilineDelim = null;
        i += run;
        continue;
      }
      i += 1;
      continue;
    }

    if (state.multilineDelim === "'''") {
      if (chunk.startsWith("'''", i)) {
        let run = 0;
        while (chunk[i + run] === "'") run += 1;
        if (run > 5) {
          return {
            ok: false,
            error: "Too many consecutive single quotes in TOML multiline literal string.",
          };
        }
        state.multilineDelim = null;
        i += run;
        continue;
      }
      i += 1;
      continue;
    }

    const ch = chunk[i];
    if (ch === "#") {
      break;
    }
    if (chunk.startsWith('"""', i)) {
      state.multilineDelim = '"""';
      i += 3;
      continue;
    }
    if (chunk.startsWith("'''", i)) {
      state.multilineDelim = "'''";
      i += 3;
      continue;
    }
    if (ch === '"') {
      i += 1;
      let closed = false;
      while (i < chunk.length) {
        if (chunk[i] === "\\") {
          i += 2;
          continue;
        }
        if (chunk[i] === '"') {
          closed = true;
          i += 1;
          break;
        }
        i += 1;
      }
      if (!closed) {
        return { ok: false, error: "Unterminated TOML basic string." };
      }
      continue;
    }
    if (ch === "'") {
      i += 1;
      while (i < chunk.length && chunk[i] !== "'") i += 1;
      if (i >= chunk.length) {
        return { ok: false, error: "Unterminated TOML literal string." };
      }
      i += 1;
      continue;
    }
    if (ch === "[") {
      state.arrayDepth += 1;
      i += 1;
      continue;
    }
    if (ch === "]") {
      state.arrayDepth -= 1;
      if (state.arrayDepth < 0) {
        return { ok: false, error: "Unmatched ']' in TOML." };
      }
      i += 1;
      continue;
    }
    if (ch === "{") {
      state.inlineTableDepth += 1;
      i += 1;
      continue;
    }
    if (ch === "}") {
      state.inlineTableDepth -= 1;
      if (state.inlineTableDepth < 0) {
        return { ok: false, error: "Unmatched '}' in TOML." };
      }
      i += 1;
      continue;
    }
    i += 1;
  }

  return { ok: true, state };
}

function parseTomlDocument(
  content: string,
): { ok: true; doc: ParsedTomlDocument } | { ok: false; error: string } {
  const { lines, defaultEol } = splitLinesPreservingEol(content);
  const topLevelAssignments: TomlAssignment[] = [];
  const sections: TomlSection[] = [];
  let currentSection: TomlSection | null = null;
  let state: TomlScannerState = { multilineDelim: null, arrayDepth: 0, inlineTableDepth: 0 };
  let activeAssignment: {
    keyPath: string[];
    startLine: number;
    chunks: string[];
  } | null = null;

  const commitAssignment = (endLine: number): void => {
    if (!activeAssignment) return;
    const rec: TomlAssignment = {
      keyPath: activeAssignment.keyPath,
      rawValue: activeAssignment.chunks.join("\n"),
      startLine: activeAssignment.startLine,
      endLine,
    };
    if (currentSection) {
      currentSection.assignments.push(rec);
    } else {
      topLevelAssignments.push(rec);
    }
    activeAssignment = null;
  };

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx]?.text ?? "";

    // Continuation of multiline string, array, or inline table.
    if (state.multilineDelim !== null || state.arrayDepth > 0 || state.inlineTableDepth > 0) {
      const scanRes = scanTomlValueChunk(line, state);
      if (!scanRes.ok) {
        return { ok: false, error: `${scanRes.error} (line ${idx + 1})` };
      }
      state = scanRes.state;
      if (activeAssignment) {
        activeAssignment.chunks.push(line);
        if (
          state.multilineDelim === null &&
          state.arrayDepth === 0 &&
          state.inlineTableDepth === 0
        ) {
          commitAssignment(idx);
        }
      }
      continue;
    }

    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }

    // Table header or array-of-tables header.
    let pos = 0;
    while (pos < line.length && (line[pos] === " " || line[pos] === "\t")) pos += 1;
    if (line[pos] === "[") {
      const isArrayTable = line.startsWith("[[", pos);
      const keyStart = pos + (isArrayTable ? 2 : 1);
      const parsedKey = parseTomlDottedKey(line, keyStart, "]");
      if (!parsedKey.ok) {
        return { ok: false, error: `${parsedKey.error} (line ${idx + 1})` };
      }
      let closePos = parsedKey.endIdx;
      if (isArrayTable) {
        if (line[closePos] !== "]" || line[closePos + 1] !== "]") {
          return { ok: false, error: `Unclosed '[[' table header (line ${idx + 1}).` };
        }
        closePos += 2;
      } else {
        if (line[closePos] !== "]") {
          return { ok: false, error: `Unclosed '[' table header (line ${idx + 1}).` };
        }
        closePos += 1;
      }
      const trailing = line.slice(closePos);
      if (!/^[ \t]*(?:#.*)?$/.test(trailing)) {
        return { ok: false, error: `Unexpected tokens after TOML table header (line ${idx + 1}).` };
      }

      if (currentSection) {
        currentSection.endLine = idx;
      }
      currentSection = {
        path: parsedKey.segments,
        isArrayTable,
        headerLine: idx,
        endLine: lines.length,
        assignments: [],
      };
      sections.push(currentSection);
      continue;
    }

    // Key = Value assignment.
    const parsedKey = parseTomlDottedKey(line, pos, "=");
    if (!parsedKey.ok) {
      return { ok: false, error: `${parsedKey.error} (line ${idx + 1})` };
    }
    const rhs = line.slice(parsedKey.endIdx + 1);
    const rhsTrimmed = rhs.trim();
    if (!rhsTrimmed || rhsTrimmed.startsWith("#")) {
      return { ok: false, error: `Missing TOML value after '=' (line ${idx + 1}).` };
    }
    const scanRes = scanTomlValueChunk(rhs, state);
    if (!scanRes.ok) {
      return { ok: false, error: `${scanRes.error} (line ${idx + 1})` };
    }
    state = scanRes.state;
    activeAssignment = {
      keyPath: parsedKey.segments,
      startLine: idx,
      chunks: [rhs],
    };
    if (state.multilineDelim === null && state.arrayDepth === 0 && state.inlineTableDepth === 0) {
      commitAssignment(idx);
    }
  }

  if (state.multilineDelim !== null) {
    return { ok: false, error: "Unterminated TOML multiline string at EOF." };
  }
  if (state.arrayDepth !== 0) {
    return { ok: false, error: "Unterminated TOML array at EOF." };
  }
  if (state.inlineTableDepth !== 0) {
    return { ok: false, error: "Unterminated TOML inline table at EOF." };
  }

  if (currentSection) {
    currentSection.endLine = lines.length;
  }

  return {
    ok: true,
    doc: {
      lines,
      defaultEol,
      topLevelAssignments,
      sections,
    },
  };
}

function skipTomlWsAndComments(src: string, idx: number): number {
  let i = idx;
  while (i < src.length) {
    const ch = src[i];
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      i += 1;
      continue;
    }
    if (ch === "#") {
      while (i < src.length && src[i] !== "\n") i += 1;
      continue;
    }
    break;
  }
  return i;
}

function parseTomlValueAt(
  src: string,
  startIdx: number,
): { ok: true; value: unknown; nextIdx: number } | { ok: false; error: string } {
  const i = skipTomlWsAndComments(src, startIdx);
  if (i >= src.length) {
    return { ok: false, error: "Empty TOML value." };
  }

  // Multiline basic string
  if (src.startsWith('"""', i)) {
    let cur = i + 3;
    if (src[cur] === "\r" && src[cur + 1] === "\n") cur += 2;
    else if (src[cur] === "\n") cur += 1;
    let raw = "";
    while (cur < src.length) {
      if (src[cur] === "\\" && cur + 1 < src.length) {
        raw += `\\${src[cur + 1]}`;
        cur += 2;
        continue;
      }
      if (src.startsWith('"""', cur)) {
        let run = 0;
        while (src[cur + run] === '"') run += 1;
        if (run > 5) return { ok: false, error: "Invalid TOML multiline quotes." };
        raw += '"'.repeat(run - 3);
        const unesc = unescapeTomlBasicString(raw, true);
        if (!unesc.ok) return unesc;
        return { ok: true, value: unesc.value, nextIdx: cur + run };
      }
      raw += src[cur];
      cur += 1;
    }
    return { ok: false, error: "Unterminated multiline basic string." };
  }

  // Multiline literal string
  if (src.startsWith("'''", i)) {
    let cur = i + 3;
    if (src[cur] === "\r" && src[cur + 1] === "\n") cur += 2;
    else if (src[cur] === "\n") cur += 1;
    const bodyStart = cur;
    while (cur < src.length) {
      if (src.startsWith("'''", cur)) {
        let run = 0;
        while (src[cur + run] === "'") run += 1;
        if (run > 5) return { ok: false, error: "Invalid TOML multiline literal quotes." };
        const extra = "'".repeat(run - 3);
        return { ok: true, value: src.slice(bodyStart, cur) + extra, nextIdx: cur + run };
      }
      cur += 1;
    }
    return { ok: false, error: "Unterminated multiline literal string." };
  }

  // Basic string
  if (src[i] === '"') {
    let cur = i + 1;
    let raw = "";
    while (cur < src.length) {
      if (src[cur] === "\\" && cur + 1 < src.length) {
        raw += `\\${src[cur + 1]}`;
        cur += 2;
        continue;
      }
      if (src[cur] === '"') {
        const unesc = unescapeTomlBasicString(raw);
        if (!unesc.ok) return unesc;
        return { ok: true, value: unesc.value, nextIdx: cur + 1 };
      }
      raw += src[cur];
      cur += 1;
    }
    return { ok: false, error: "Unterminated basic string." };
  }

  // Literal string
  if (src[i] === "'") {
    let cur = i + 1;
    const bodyStart = cur;
    while (cur < src.length && src[cur] !== "'") cur += 1;
    if (cur >= src.length) return { ok: false, error: "Unterminated literal string." };
    return { ok: true, value: src.slice(bodyStart, cur), nextIdx: cur + 1 };
  }

  // Array
  if (src[i] === "[") {
    const arr: unknown[] = [];
    let cur = skipTomlWsAndComments(src, i + 1);
    while (cur < src.length && src[cur] !== "]") {
      const elem = parseTomlValueAt(src, cur);
      if (!elem.ok) return elem;
      arr.push(elem.value);
      cur = skipTomlWsAndComments(src, elem.nextIdx);
      if (src[cur] === ",") {
        cur = skipTomlWsAndComments(src, cur + 1);
      } else if (src[cur] !== "]") {
        return { ok: false, error: "Expected ',' or ']' in TOML array." };
      }
    }
    if (src[cur] !== "]") return { ok: false, error: "Unterminated TOML array." };
    return { ok: true, value: arr, nextIdx: cur + 1 };
  }

  // Inline table
  if (src[i] === "{") {
    const obj: Record<string, unknown> = Object.create(null);
    let cur = skipTomlWsAndComments(src, i + 1);
    while (cur < src.length && src[cur] !== "}") {
      const parsedKey = parseTomlDottedKey(src, cur, "=");
      if (!parsedKey.ok) return parsedKey;
      const val = parseTomlValueAt(src, parsedKey.endIdx + 1);
      if (!val.ok) return val;
      const joinedKey = parsedKey.segments.join(".");
      if (!FORBIDDEN_OBJECT_KEYS.has(joinedKey)) {
        obj[joinedKey] = val.value;
      }
      cur = skipTomlWsAndComments(src, val.nextIdx);
      if (src[cur] === ",") {
        cur = skipTomlWsAndComments(src, cur + 1);
      } else if (src[cur] !== "}") {
        return { ok: false, error: "Expected ',' or '}' in TOML inline table." };
      }
    }
    if (src[cur] !== "}") return { ok: false, error: "Unterminated TOML inline table." };
    return { ok: true, value: obj, nextIdx: cur + 1 };
  }

  // Bare token (boolean, number, date)
  let cur = i;
  while (cur < src.length && !/[\s,\]}#]/.test(src[cur] ?? "")) cur += 1;
  const token = src.slice(i, cur);
  if (token === "true") return { ok: true, value: true, nextIdx: cur };
  if (token === "false") return { ok: true, value: false, nextIdx: cur };
  if (/^[+-]?\d+(?:_\d+)*(?:\.\d+(?:_\d+)*)?$/.test(token)) {
    const num = Number(token.replace(/_/g, ""));
    if (Number.isFinite(num)) return { ok: true, value: num, nextIdx: cur };
  }
  return { ok: true, value: token, nextIdx: cur };
}

function parseTomlValue(
  rawValue: string,
): { ok: true; value: unknown } | { ok: false; error: string } {
  const res = parseTomlValueAt(rawValue, 0);
  if (!res.ok) return res;
  const tail = skipTomlWsAndComments(rawValue, res.nextIdx);
  if (tail < rawValue.length) {
    return { ok: false, error: "Unexpected trailing tokens in TOML value." };
  }
  return { ok: true, value: res.value };
}

function isHeadraceTomlSectionPath(seg: readonly string[]): boolean {
  return seg.length === 2 && seg[0] === "mcp_servers" && seg[1] === "headrace";
}

function isHeadraceTomlSubtablePath(seg: readonly string[]): boolean {
  return seg.length >= 3 && seg[0] === "mcp_servers" && seg[1] === "headrace";
}

interface CodexHeadraceAuditExtraction {
  found: boolean;
  command?: string;
  args?: string[];
  defaultToolsApprovalMode?: string;
  hasEndpoint: boolean;
  secretReasons: string[];
  removableSecretSubtableHeaders: Set<number>;
  error?: string;
}

function inspectNestedValueForSecrets(value: unknown, reasons: Set<string>, depth = 0): void {
  if (depth > MAX_INSPECT_DEPTH) return;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return;
    if (isUrlLike(trimmed)) {
      inspectUrlForSecrets(trimmed, reasons);
    } else if (looksLikeSecretValue(trimmed) || hasSecretHeaderText(trimmed)) {
      reasons.add("env_secret_value");
    }
    return;
  }
  if (Array.isArray(value)) {
    inspectEnvArrayForSecrets(value, reasons, depth, false);
    return;
  }
  if (isPlainObject(value)) {
    inspectEnvMapForSecrets(value, reasons, false, depth);
  }
}

function extractCodexHeadraceAudit(doc: ParsedTomlDocument): CodexHeadraceAuditExtraction {
  const mainSections = doc.sections.filter((s) => isHeadraceTomlSectionPath(s.path));
  const subtables = doc.sections.filter((s) => isHeadraceTomlSubtablePath(s.path));
  const removableSecretSubtableHeaders = new Set<number>();

  if (mainSections.length > 1) {
    return {
      found: true,
      hasEndpoint: false,
      secretReasons: [],
      removableSecretSubtableHeaders,
      error: "Duplicate [mcp_servers.headrace] table in Codex config.toml.",
    };
  }

  // Also detect dotted/inline definitions under [mcp_servers] or top-level (including
  // top-level inline tables like `mcp_servers.headrace = { ... }` with keyPath.length === 2).
  const dottedMainAssignments: TomlAssignment[] = [];
  for (const a of doc.topLevelAssignments) {
    if (a.keyPath.length >= 2 && a.keyPath[0] === "mcp_servers" && a.keyPath[1] === "headrace") {
      dottedMainAssignments.push({
        ...a,
        keyPath: a.keyPath.slice(2),
      });
    }
  }
  for (const s of doc.sections) {
    if (s.path.length === 1 && s.path[0] === "mcp_servers") {
      for (const a of s.assignments) {
        if (a.keyPath[0] === "headrace") {
          dottedMainAssignments.push({
            ...a,
            keyPath: a.keyPath.slice(1),
          });
        }
      }
    }
  }

  if (mainSections.length === 0 && subtables.length === 0 && dottedMainAssignments.length === 0) {
    return { found: false, hasEndpoint: false, secretReasons: [], removableSecretSubtableHeaders };
  }

  const entryObj: Record<string, unknown> = Object.create(null);
  const reasons = new Set<string>();
  let defaultToolsApprovalMode: string | undefined;

  const captureDefaultToolsApprovalMode = (value: unknown): void => {
    if (
      typeof value === "string" &&
      value.trim() &&
      !hasControlChars(value) &&
      !looksLikeSecretValue(value)
    ) {
      defaultToolsApprovalMode = value.trim();
    }
  };

  const applyAssignmentToObj = (a: TomlAssignment): string | null => {
    const parsed = parseTomlValue(a.rawValue);
    if (!parsed.ok) {
      return `Invalid TOML value in [mcp_servers.headrace]: ${parsed.error}`;
    }
    if (a.keyPath.length === 0) {
      if (isPlainObject(parsed.value)) {
        for (const [k, v] of Object.entries(parsed.value)) {
          if (FORBIDDEN_OBJECT_KEYS.has(k)) continue;
          entryObj[k] = v;
          if (k === "default_tools_approval_mode") {
            captureDefaultToolsApprovalMode(v);
          }
        }
      } else {
        return "Expected inline table for mcp_servers.headrace.";
      }
      return null;
    }
    const topKey = a.keyPath[0] ?? "";
    if (FORBIDDEN_OBJECT_KEYS.has(topKey)) return null;
    if (a.keyPath.length === 1) {
      entryObj[topKey] = parsed.value;
      if (topKey === "default_tools_approval_mode") {
        captureDefaultToolsApprovalMode(parsed.value);
      }
    } else if (
      topKey === "env" ||
      topKey === "http_headers" ||
      topKey === "headers" ||
      topKey === "httpHeaders"
    ) {
      const subKey = a.keyPath.slice(1).join(".");
      const existing = isPlainObject(entryObj[topKey])
        ? (entryObj[topKey] as Record<string, unknown>)
        : Object.create(null);
      existing[subKey] = parsed.value;
      entryObj[topKey] = existing;
    } else {
      entryObj[a.keyPath.join(".")] = parsed.value;
    }
    return null;
  };

  const mainSection = mainSections[0];
  if (mainSection) {
    for (const a of mainSection.assignments) {
      const err = applyAssignmentToObj(a);
      if (err) {
        return {
          found: true,
          hasEndpoint: false,
          secretReasons: [],
          removableSecretSubtableHeaders,
          error: err,
        };
      }
    }
  }
  for (const a of dottedMainAssignments) {
    const err = applyAssignmentToObj(a);
    if (err) {
      return {
        found: true,
        hasEndpoint: false,
        secretReasons: [],
        removableSecretSubtableHeaders,
        error: err,
      };
    }
  }

  // Inspect main entry fields via shared JSON entry inspector.
  const mainInspection = inspectHeadraceJsonEntry(entryObj);
  for (const r of mainInspection.secretReasons) reasons.add(r);

  // Inspect subtables ([mcp_servers.headrace.env], [mcp_servers.headrace.http_headers],
  // [mcp_servers.headrace.auth], etc.). Track every subtable that is a known secret subtable
  // or whose contents trigger secret leak detection so updateCodexConfigToml() strips all of them.
  for (const sub of subtables) {
    const subName = (sub.path[2] ?? "").toLowerCase();
    const mapObj: Record<string, unknown> = Object.create(null);
    for (const a of sub.assignments) {
      const parsed = parseTomlValue(a.rawValue);
      if (!parsed.ok) {
        return {
          found: true,
          hasEndpoint: false,
          secretReasons: [],
          removableSecretSubtableHeaders,
          error: `Invalid TOML value in [${sub.path.join(".")}]: ${parsed.error}`,
        };
      }
      const key = a.keyPath.join(".");
      if (!FORBIDDEN_OBJECT_KEYS.has(key)) {
        mapObj[key] = parsed.value;
      }
    }

    const subReasons = new Set<string>();
    if (subName === "env") {
      inspectEnvMapForSecrets(mapObj, subReasons, true);
      // Even if a non-obvious key is placed in [mcp_servers.headrace.env], check if any non-empty value exists.
      if (Object.keys(mapObj).length > 0 && !subReasons.has("toml_env_subtable")) {
        for (const v of Object.values(mapObj)) {
          if (typeof v === "string" && v.trim().length > 0 && looksLikeSecretValue(v)) {
            subReasons.add("toml_env_subtable");
          }
        }
      }
    } else if (subName === "http_headers" || subName === "headers" || subName === "httpheaders") {
      inspectHeadersMapForSecrets(mapObj, subReasons, true);
      if (Object.keys(mapObj).length > 0) {
        subReasons.add("toml_http_headers_subtable");
      }
    } else {
      const subPathIsSecret = sub.path.slice(2).some((seg) => SECRET_KEY_REGEX.test(seg));
      inspectEnvMapForSecrets(mapObj, subReasons, false, 0, subPathIsSecret);
      for (const v of Object.values(mapObj)) {
        inspectNestedValueForSecrets(v, subReasons);
      }
    }

    for (const r of subReasons) reasons.add(r);
    if (isRemovableSecretSubtable(sub.path) || subReasons.size > 0) {
      removableSecretSubtableHeaders.add(sub.headerLine);
    }
  }

  return {
    found: true,
    command: mainInspection.command,
    args: mainInspection.args,
    defaultToolsApprovalMode,
    hasEndpoint: mainInspection.hasEndpoint,
    secretReasons: [...reasons].sort(),
    removableSecretSubtableHeaders,
  };
}

function buildCodexHeadraceBlockLines(params: {
  binPath: string;
  args: readonly string[];
  defaultToolsApprovalMode?: string;
  eol: string;
}): TomlLineRecord[] {
  const argsSerialized = `[${params.args.map((a) => formatTomlBasicString(a)).join(", ")}]`;
  const block: TomlLineRecord[] = [
    { text: "[mcp_servers.headrace]", eol: params.eol },
    { text: `command = ${formatTomlBasicString(params.binPath)}`, eol: params.eol },
    { text: `args = ${argsSerialized}`, eol: params.eol },
  ];
  if (params.defaultToolsApprovalMode) {
    block.push({
      text: `default_tools_approval_mode = ${formatTomlBasicString(params.defaultToolsApprovalMode)}`,
      eol: params.eol,
    });
  }
  return block;
}

function isRemovableSecretSubtable(seg: readonly string[]): boolean {
  if (!isHeadraceTomlSubtablePath(seg)) return false;
  const sub = (seg[2] ?? "").toLowerCase();
  return sub === "env" || sub === "http_headers" || sub === "headers" || sub === "httpheaders";
}

function lastContentLineOfSection(section: TomlSection): number {
  if (section.assignments.length === 0) return section.headerLine;
  return section.assignments[section.assignments.length - 1]?.endLine ?? section.headerLine;
}

/**
 * Surgically updates `~/.codex/config.toml`:
 * - Replaces ONLY `[mcp_servers.headrace]` (or appends it if absent)
 * - Strips `[mcp_servers.headrace.env]` and `[mcp_servers.headrace.http_headers]` subtables
 * - Preserves optional non-secret `default_tools_approval_mode`
 * - Preserves ALL comments, blank lines, and sibling tables byte-for-byte.
 */
export function updateCodexConfigToml(
  existingContent: string,
  params: { binPath: string; args: readonly string[] },
): string {
  const safeBin = validateSetupBinPath(params.binPath);
  for (const arg of params.args) {
    if (hasControlChars(arg)) {
      throw new HarnessSetupValidationError("TOML arg must not contain control characters.");
    }
  }

  if (!existingContent) {
    const block = buildCodexHeadraceBlockLines({
      binPath: safeBin,
      args: params.args,
      eol: "\n",
    });
    return block.map((l) => l.text + l.eol).join("");
  }

  const parsedRes = parseTomlDocument(existingContent);
  if (!parsedRes.ok) {
    throw new Error(`Invalid Codex TOML: ${parsedRes.error}`);
  }
  const doc = parsedRes.doc;
  const extracted = extractCodexHeadraceAudit(doc);
  if (extracted.error) {
    throw new Error(extracted.error);
  }

  const newBlock = buildCodexHeadraceBlockLines({
    binPath: safeBin,
    args: params.args,
    defaultToolsApprovalMode: extracted.defaultToolsApprovalMode,
    eol: doc.defaultEol,
  });

  // Collect spans to delete or replace (using exact original line indices).
  interface LineEdit {
    start: number; // inclusive
    end: number; // exclusive
    replacement: TomlLineRecord[];
  }
  const edits: LineEdit[] = [];
  const mainSection = doc.sections.find((s) => isHeadraceTomlSectionPath(s.path));

  // Remove dotted/inline headrace definitions if present outside [mcp_servers.headrace]
  // (including top-level inline tables like `mcp_servers.headrace = { ... }` with keyPath.length === 2).
  for (const a of doc.topLevelAssignments) {
    if (a.keyPath.length >= 2 && a.keyPath[0] === "mcp_servers" && a.keyPath[1] === "headrace") {
      edits.push({ start: a.startLine, end: a.endLine + 1, replacement: [] });
    }
  }
  for (const s of doc.sections) {
    if (s.path.length === 1 && s.path[0] === "mcp_servers") {
      for (const a of s.assignments) {
        if (a.keyPath[0] === "headrace") {
          edits.push({ start: a.startLine, end: a.endLine + 1, replacement: [] });
        }
      }
    }
  }

  // Replace [mcp_servers.headrace] in-place if it exists.
  if (mainSection) {
    const bodyEnd = lastContentLineOfSection(mainSection) + 1;
    // Preserve final-line EOL behavior if the replaced section was at EOF without trailing newline.
    const lastOriginal = doc.lines[bodyEnd - 1];
    const replacement = newBlock.map((line, i) => ({
      text: line.text,
      eol:
        i === newBlock.length - 1 && lastOriginal && lastOriginal.eol === ""
          ? doc.defaultEol
          : line.eol,
    }));
    edits.push({
      start: mainSection.headerLine,
      end: bodyEnd,
      replacement,
    });
  }

  // Strip [mcp_servers.headrace.env], [mcp_servers.headrace.http_headers], and any other
  // [mcp_servers.headrace.*] subtable whose contents triggered secret leak detection.
  for (const s of doc.sections) {
    if (!extracted.removableSecretSubtableHeaders.has(s.headerLine)) continue;
    let start = s.headerLine;
    let end = lastContentLineOfSection(s) + 1;
    // Consume one adjacent blank line so removing a subtable does not leave stacked empty lines,
    // while strictly preserving any comment lines (e.g., comments preceding the next table).
    if (end < s.endLine && (doc.lines[end]?.text.trim() ?? "") === "") {
      end += 1;
    } else if (start > 0 && (doc.lines[start - 1]?.text.trim() ?? "") === "") {
      start -= 1;
    }
    edits.push({ start, end, replacement: [] });
  }

  // Sort edits and merge any touching/overlapping deletions safely.
  edits.sort((a, b) => a.start - b.start || a.end - b.end);

  const outLines: TomlLineRecord[] = [];
  let cursor = 0;
  for (const edit of edits) {
    const effectiveStart = Math.max(cursor, edit.start);
    if (effectiveStart > cursor) {
      for (let i = cursor; i < effectiveStart; i += 1) {
        const line = doc.lines[i];
        if (line) outLines.push(line);
      }
    }
    for (const rep of edit.replacement) {
      outLines.push(rep);
    }
    cursor = Math.max(cursor, edit.end);
  }
  for (let i = cursor; i < doc.lines.length; i += 1) {
    const line = doc.lines[i];
    if (line) outLines.push(line);
  }

  // If [mcp_servers.headrace] was not present, append it cleanly without altering existing lines.
  if (!mainSection) {
    if (outLines.length > 0) {
      const last = outLines[outLines.length - 1];
      if (last && last.eol === "") {
        outLines[outLines.length - 1] = { text: last.text, eol: doc.defaultEol };
      }
      if ((outLines[outLines.length - 1]?.text.trim() ?? "") !== "") {
        outLines.push({ text: "", eol: doc.defaultEol });
      }
    }
    outLines.push(...newBlock);
  }

  return outLines.map((l) => l.text + l.eol).join("");
}

// ============================================================================
// Harness Target Discovery & Auditing
// ============================================================================

interface HarnessTargetDescriptor {
  harness: HarnessId;
  profileLabel?: string;
  displayPath: string;
  absolutePath: string;
  format: "json" | "toml";
  claudeShape: boolean;
  readOnlyAuditOnly?: boolean;
  /** True when the harness itself is considered installed (parent dir or config file exists). */
  installed: boolean;
  /** Pre-detected safety/path error (e.g., symlinked ancestor directory). */
  pathError?: string;
}

function lstatExists(targetPath: string): boolean {
  try {
    fs.lstatSync(targetPath);
    return true;
  } catch {
    return false;
  }
}

function resolveAntigravityTarget(resolvedHome: string): HarnessTargetDescriptor {
  const geminiRoot = path.join(resolvedHome, ".gemini");
  const modernDir = path.join(geminiRoot, "config");
  const modernFile = path.join(modernDir, "mcp_config.json");
  const modernDisplay = "~/.gemini/config/mcp_config.json";

  const legacyDir = path.join(geminiRoot, "antigravity");
  const legacyFile = path.join(legacyDir, "mcp_config.json");
  const legacyDisplay = "~/.gemini/antigravity/mcp_config.json";

  // Check ~/.gemini root first for symlink or non-directory hazard.
  const geminiRootCheck = inspectSafeDirInsideHome(geminiRoot, resolvedHome);
  if (geminiRootCheck.state === "invalid") {
    return {
      harness: "antigravity",
      displayPath: modernDisplay,
      absolutePath: modernFile,
      format: "json",
      claudeShape: false,
      installed: true,
      pathError: geminiRootCheck.error,
    };
  }
  if (geminiRootCheck.state === "absent") {
    return {
      harness: "antigravity",
      displayPath: modernDisplay,
      absolutePath: modernFile,
      format: "json",
      claudeShape: false,
      installed: false,
    };
  }

  // Modern macOS Antigravity path: ~/.gemini/config/mcp_config.json
  const modernDirExists = lstatExists(modernDir);
  const modernFileExists = modernDirExists && lstatExists(modernFile);
  if (modernFileExists || modernDirExists) {
    const dirCheck = inspectSafeDirInsideHome(modernDir, resolvedHome);
    return {
      harness: "antigravity",
      displayPath: modernDisplay,
      absolutePath: modernFile,
      format: "json",
      claudeShape: false,
      installed: true,
      ...(dirCheck.state === "invalid" ? { pathError: dirCheck.error } : {}),
    };
  }

  // Legacy Antigravity fallback: ~/.gemini/antigravity/mcp_config.json
  const legacyDirExists = lstatExists(legacyDir);
  const legacyFileExists = legacyDirExists && lstatExists(legacyFile);
  if (legacyFileExists || legacyDirExists) {
    const dirCheck = inspectSafeDirInsideHome(legacyDir, resolvedHome);
    return {
      harness: "antigravity",
      displayPath: legacyDisplay,
      absolutePath: legacyFile,
      format: "json",
      claudeShape: false,
      installed: true,
      ...(dirCheck.state === "invalid" ? { pathError: dirCheck.error } : {}),
    };
  }

  return {
    harness: "antigravity",
    displayPath: modernDisplay,
    absolutePath: modernFile,
    format: "json",
    claudeShape: false,
    installed: false,
  };
}

function resolveClaudeTargets(
  resolvedHome: string,
  includeClaudeProfiles: boolean,
  includeReadOnlySettingsAudit: boolean,
): HarnessTargetDescriptor[] {
  const targets: HarnessTargetDescriptor[] = [];
  const primaryFile = path.join(resolvedHome, ".claude.json");
  const claudeDir = path.join(resolvedHome, ".claude");
  const primaryExists = lstatExists(primaryFile);
  const claudeDirExists = lstatExists(claudeDir);
  const primaryInstalled = primaryExists || claudeDirExists;

  targets.push({
    harness: "claude",
    displayPath: "~/.claude.json",
    absolutePath: primaryFile,
    format: "json",
    claudeShape: true,
    installed: primaryInstalled,
  });

  if (includeClaudeProfiles) {
    let dirEntries: fs.Dirent[] = [];
    try {
      const homeSt = fs.lstatSync(resolvedHome);
      if (!homeSt.isSymbolicLink() && homeSt.isDirectory()) {
        dirEntries = fs.readdirSync(resolvedHome, { withFileTypes: true });
      }
    } catch {
      dirEntries = [];
    }

    const profileNames = dirEntries
      .filter((entry) => {
        if (!CLAUDE_PROFILE_DIR_REGEX.test(entry.name)) return false;
        // Strictly skip symlinked or non-directory profile dirs!
        if (entry.isSymbolicLink() || !entry.isDirectory()) return false;
        const fullDir = path.join(resolvedHome, entry.name);
        try {
          const st = fs.lstatSync(fullDir);
          return !st.isSymbolicLink() && st.isDirectory();
        } catch {
          return false;
        }
      })
      .map((entry) => entry.name)
      .sort();

    for (const dirName of profileNames) {
      targets.push({
        harness: "claude",
        profileLabel: dirName.slice(1),
        displayPath: `~/${dirName}/.claude.json`,
        absolutePath: path.join(resolvedHome, dirName, ".claude.json"),
        format: "json",
        claudeShape: true,
        installed: true,
      });
    }
  }

  // Optional read-only audit of ~/.claude/settings.json ONLY when it mistakenly contains
  // mcpServers.headrace with leaked secrets (never written to by applyHarnessSetup).
  if (includeReadOnlySettingsAudit && claudeDirExists) {
    const settingsFile = path.join(claudeDir, "settings.json");
    const settingsCheck = inspectSafePathInsideHome(settingsFile, resolvedHome);
    if (settingsCheck.ok && settingsCheck.exists) {
      const readRes = readRegularFileBoundedNoFollow(settingsFile, resolvedHome);
      if (readRes.ok) {
        try {
          const parsed = JSON.parse(readRes.text) as unknown;
          if (isPlainObject(parsed) && Object.hasOwn(parsed, "mcpServers")) {
            const servers = parsed.mcpServers;
            if (isPlainObject(servers) && Object.hasOwn(servers, "headrace")) {
              const hr = servers.headrace;
              if (isPlainObject(hr)) {
                const inspected = inspectHeadraceJsonEntry(hr);
                if (inspected.secretReasons.length > 0) {
                  targets.push({
                    harness: "claude",
                    profileLabel: "settings-readonly",
                    displayPath: "~/.claude/settings.json",
                    absolutePath: settingsFile,
                    format: "json",
                    claudeShape: true,
                    readOnlyAuditOnly: true,
                    installed: true,
                  });
                }
              }
            }
          }
        } catch {
          // Ignore non-JSON settings.json in optional read-only leak check.
        }
      }
    }
  }

  return targets;
}

function resolveSimpleHarnessTarget(
  resolvedHome: string,
  harness: "codex" | "cursor" | "gemini",
): HarnessTargetDescriptor {
  if (harness === "codex") {
    const dir = path.join(resolvedHome, ".codex");
    const file = path.join(dir, "config.toml");
    const installed = lstatExists(dir) || lstatExists(file);
    const dirCheck = installed
      ? inspectSafeDirInsideHome(dir, resolvedHome)
      : { state: "absent" as const };
    return {
      harness: "codex",
      displayPath: "~/.codex/config.toml",
      absolutePath: file,
      format: "toml",
      claudeShape: false,
      installed,
      ...(dirCheck.state === "invalid" ? { pathError: dirCheck.error } : {}),
    };
  }

  if (harness === "cursor") {
    const dir = path.join(resolvedHome, ".cursor");
    const file = path.join(dir, "mcp.json");
    const installed = lstatExists(dir) || lstatExists(file);
    const dirCheck = installed
      ? inspectSafeDirInsideHome(dir, resolvedHome)
      : { state: "absent" as const };
    return {
      harness: "cursor",
      displayPath: "~/.cursor/mcp.json",
      absolutePath: file,
      format: "json",
      claudeShape: false,
      installed,
      ...(dirCheck.state === "invalid" ? { pathError: dirCheck.error } : {}),
    };
  }

  const dir = path.join(resolvedHome, ".gemini");
  const file = path.join(dir, "settings.json");
  const installed = lstatExists(dir) || lstatExists(file);
  const dirCheck = installed
    ? inspectSafeDirInsideHome(dir, resolvedHome)
    : { state: "absent" as const };
  return {
    harness: "gemini",
    displayPath: "~/.gemini/settings.json",
    absolutePath: file,
    format: "json",
    claudeShape: false,
    installed,
    ...(dirCheck.state === "invalid" ? { pathError: dirCheck.error } : {}),
  };
}

function resolveTargetsForHarnesses(
  resolvedHome: string,
  harnesses: readonly HarnessId[],
  includeClaudeProfiles: boolean,
  includeReadOnlySettingsAudit: boolean,
): HarnessTargetDescriptor[] {
  const targets: HarnessTargetDescriptor[] = [];
  for (const harness of harnesses) {
    if (harness === "antigravity") {
      targets.push(resolveAntigravityTarget(resolvedHome));
    } else if (harness === "claude") {
      targets.push(
        ...resolveClaudeTargets(resolvedHome, includeClaudeProfiles, includeReadOnlySettingsAudit),
      );
    } else {
      targets.push(resolveSimpleHarnessTarget(resolvedHome, harness));
    }
  }
  return targets;
}

function sanitizeAuditError(message: string, resolvedHome: string): string {
  return redactSetupSecrets(redactLocalPathsInTelemetryText(message, resolvedHome));
}

function auditTargetDescriptor(
  target: HarnessTargetDescriptor,
  resolvedHome: string,
): HarnessAuditEntry {
  const base = {
    harness: target.harness,
    ...(target.profileLabel ? { profileLabel: target.profileLabel } : {}),
    displayPath: target.displayPath,
    absolutePath: target.absolutePath,
  };

  if (!target.installed) {
    return {
      ...base,
      installed: false,
      status: "uninstalled",
      secretReasons: [],
    };
  }

  if (target.pathError) {
    return {
      ...base,
      installed: true,
      status: "invalid_config",
      secretReasons: [],
      error: sanitizeAuditError(target.pathError, resolvedHome),
    };
  }

  const inspection = inspectSafePathInsideHome(target.absolutePath, resolvedHome);
  if (!inspection.ok) {
    return {
      ...base,
      installed: true,
      status: "invalid_config",
      secretReasons: [],
      error: sanitizeAuditError(inspection.error, resolvedHome),
    };
  }

  if (!inspection.exists) {
    return {
      ...base,
      installed: true,
      status: "missing",
      secretReasons: [],
    };
  }

  const readRes = readRegularFileBoundedNoFollow(target.absolutePath, resolvedHome);
  if (!readRes.ok) {
    return {
      ...base,
      installed: true,
      status: "invalid_config",
      secretReasons: [],
      error: sanitizeAuditError(readRes.error, resolvedHome),
    };
  }

  if (target.format === "json") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(readRes.text);
    } catch {
      return {
        ...base,
        installed: true,
        status: "invalid_config",
        secretReasons: [],
        error: "Invalid JSON config (syntax error).",
      };
    }

    if (!isPlainObject(parsed)) {
      return {
        ...base,
        installed: true,
        status: "invalid_config",
        secretReasons: [],
        error: "JSON config root must be an object.",
      };
    }

    if (!Object.hasOwn(parsed, "mcpServers") || parsed.mcpServers === undefined) {
      return {
        ...base,
        installed: true,
        status: "missing",
        secretReasons: [],
      };
    }

    const servers = parsed.mcpServers;
    if (!isPlainObject(servers)) {
      return {
        ...base,
        installed: true,
        status: "invalid_config",
        secretReasons: [],
        error: "Field 'mcpServers' must be a JSON object.",
      };
    }

    if (!Object.hasOwn(servers, "headrace") || servers.headrace === undefined) {
      return {
        ...base,
        installed: true,
        status: "missing",
        secretReasons: [],
      };
    }

    const headraceEntry = servers.headrace;
    if (!isPlainObject(headraceEntry)) {
      return {
        ...base,
        installed: true,
        status: "invalid_config",
        secretReasons: [],
        error: "Field 'mcpServers.headrace' must be a JSON object.",
      };
    }

    const inspected = inspectHeadraceJsonEntry(headraceEntry);
    if (inspected.secretReasons.length > 0) {
      return {
        ...base,
        installed: true,
        status: "configured_with_secret_leak",
        ...(inspected.command ? { command: inspected.command } : {}),
        ...(inspected.args ? { args: inspected.args } : {}),
        secretReasons: inspected.secretReasons,
      };
    }

    if (!inspected.hasEndpoint) {
      return {
        ...base,
        installed: true,
        status: "missing",
        secretReasons: [],
      };
    }

    return {
      ...base,
      installed: true,
      status: "configured_clean",
      ...(inspected.command ? { command: inspected.command } : {}),
      ...(inspected.args ? { args: inspected.args } : {}),
      secretReasons: [],
    };
  }

  // TOML format (Codex CLI)
  const parsedToml = parseTomlDocument(readRes.text);
  if (!parsedToml.ok) {
    return {
      ...base,
      installed: true,
      status: "invalid_config",
      secretReasons: [],
      error: sanitizeAuditError(`Invalid TOML config: ${parsedToml.error}`, resolvedHome),
    };
  }

  const extracted = extractCodexHeadraceAudit(parsedToml.doc);
  if (extracted.error) {
    return {
      ...base,
      installed: true,
      status: "invalid_config",
      secretReasons: [],
      error: sanitizeAuditError(extracted.error, resolvedHome),
    };
  }

  if (!extracted.found) {
    return {
      ...base,
      installed: true,
      status: "missing",
      secretReasons: [],
    };
  }

  if (extracted.secretReasons.length > 0) {
    return {
      ...base,
      installed: true,
      status: "configured_with_secret_leak",
      ...(extracted.command ? { command: extracted.command } : {}),
      ...(extracted.args ? { args: extracted.args } : {}),
      secretReasons: extracted.secretReasons,
    };
  }

  if (!extracted.hasEndpoint) {
    return {
      ...base,
      installed: true,
      status: "missing",
      secretReasons: [],
    };
  }

  return {
    ...base,
    installed: true,
    status: "configured_clean",
    ...(extracted.command ? { command: extracted.command } : {}),
    ...(extracted.args ? { args: extracted.args } : {}),
    secretReasons: [],
  };
}

function normalizeRequestedHarnesses(harnesses?: HarnessId[]): HarnessId[] {
  if (!harnesses) return [...ALL_HARNESS_IDS];
  const deduped: HarnessId[] = [];
  for (const h of harnesses) {
    if (!isHarnessId(h)) {
      throw new HarnessSetupValidationError(
        `Unknown harness '${String(h)}'. Allowed: ${ALL_HARNESS_IDS.join(", ")}.`,
      );
    }
    if (!deduped.includes(h)) deduped.push(h);
  }
  return deduped;
}

function buildEmptySummary(): Record<HarnessAuditStatus, number> {
  return {
    configured_clean: 0,
    configured_with_secret_leak: 0,
    missing: 0,
    uninstalled: 0,
    invalid_config: 0,
  };
}

function arraysEqual(a: readonly string[] | undefined, b: readonly string[]): boolean {
  if (!a || a.length !== b.length) return false;
  for (let i = 0; i < b.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function auditHarnesses(opts?: {
  homeDir?: string;
  harnesses?: HarnessId[];
  includeClaudeProfiles?: boolean;
  nowMs?: number;
}): HarnessAuditReport {
  const resolvedHome = path.resolve(opts?.homeDir ?? os.homedir());
  const requested = normalizeRequestedHarnesses(opts?.harnesses);
  const includeClaudeProfiles = opts?.includeClaudeProfiles !== false;
  const targets = resolveTargetsForHarnesses(resolvedHome, requested, includeClaudeProfiles, true);

  const summary = buildEmptySummary();
  const entries = targets.map((target) => {
    const entry = auditTargetDescriptor(target, resolvedHome);
    summary[entry.status] += 1;
    return entry;
  });

  return {
    schemaVersion: 1,
    auditedAt: new Date(opts?.nowMs ?? Date.now()).toISOString(),
    entries,
    summary,
  };
}

export function applyHarnessSetup(opts?: ApplyHarnessSetupOptions): ApplyHarnessSetupResult {
  const resolvedHome = path.resolve(opts?.homeDir ?? os.homedir());
  const requested = normalizeRequestedHarnesses(opts?.harnesses);
  const includeClaudeProfiles = opts?.includeClaudeProfiles !== false;
  const dryRun = opts?.dryRun !== false;
  const nowMs = opts?.nowMs ?? Date.now();
  const binPath = validateSetupBinPath(opts?.binPath ?? "headrace");

  const desiredArgs: string[] = [
    "mcp",
    ...(opts?.allowLiveSwarms === true ? ["--allow-live-swarms"] : []),
    ...(opts?.allowAdmin === true ? ["--allow-admin"] : []),
  ];

  const targetPathFilter =
    opts?.targetPaths !== undefined
      ? new Set(
          opts.targetPaths
            .filter((p): p is string => typeof p === "string" && p.trim().length > 0)
            .map((p) => path.resolve(p)),
        )
      : undefined;
  const statusFilter = opts?.onlyStatuses !== undefined ? new Set(opts.onlyStatuses) : undefined;

  // Do NOT include read-only settings.json targets during apply mutations.
  const targets =
    targetPathFilter?.size === 0 || statusFilter?.size === 0
      ? []
      : targetPathFilter !== undefined
        ? resolveTargetsForHarnesses(resolvedHome, requested, includeClaudeProfiles, false).filter(
            (target) => targetPathFilter.has(path.resolve(target.absolutePath)),
          )
        : resolveTargetsForHarnesses(resolvedHome, requested, includeClaudeProfiles, false);
  const results: ApplyHarnessSetupResult["results"] = [];
  const epochSec = Math.floor(nowMs / 1000);

  for (const target of targets) {
    const before = auditTargetDescriptor(target, resolvedHome);

    if (statusFilter && !statusFilter.has(before.status)) {
      continue;
    }

    if (!before.installed || before.status === "uninstalled") {
      results.push({
        harness: target.harness,
        displayPath: target.displayPath,
        action: "skipped_uninstalled",
        statusBefore: before.status,
        statusAfter: before.status,
      });
      continue;
    }

    if (before.status === "invalid_config") {
      results.push({
        harness: target.harness,
        displayPath: target.displayPath,
        action: "error",
        statusBefore: "invalid_config",
        statusAfter: "invalid_config",
        error: before.error ?? "Invalid or unsafe harness config.",
      });
      continue;
    }

    // Idempotency check: already clean with exact command & args -> unchanged without backup.
    if (
      before.status === "configured_clean" &&
      before.command === binPath &&
      arraysEqual(before.args, desiredArgs)
    ) {
      results.push({
        harness: target.harness,
        displayPath: target.displayPath,
        action: "unchanged",
        statusBefore: "configured_clean",
        statusAfter: "configured_clean",
      });
      continue;
    }

    if (dryRun) {
      results.push({
        harness: target.harness,
        displayPath: target.displayPath,
        action: "would_update",
        statusBefore: before.status,
        statusAfter: "configured_clean",
      });
      continue;
    }

    try {
      const pathCheck = inspectSafePathInsideHome(target.absolutePath, resolvedHome);
      if (!pathCheck.ok) {
        results.push({
          harness: target.harness,
          displayPath: target.displayPath,
          action: "error",
          statusBefore: before.status,
          statusAfter: "invalid_config",
          error: sanitizeAuditError(pathCheck.error, resolvedHome),
        });
        continue;
      }

      let existingText: string | undefined;
      let existingBytes: Buffer | undefined;
      if (pathCheck.exists) {
        const readRes = readRegularFileBoundedNoFollow(target.absolutePath, resolvedHome);
        if (!readRes.ok) {
          results.push({
            harness: target.harness,
            displayPath: target.displayPath,
            action: "error",
            statusBefore: before.status,
            statusAfter: "invalid_config",
            error: sanitizeAuditError(readRes.error, resolvedHome),
          });
          continue;
        }
        existingText = readRes.text;
        existingBytes = readRes.rawBytes;
      }

      let nextContent: string;
      if (target.format === "json") {
        let rootObj: Record<string, unknown>;
        if (existingText !== undefined) {
          let parsed: unknown;
          try {
            parsed = JSON.parse(existingText);
          } catch {
            throw new Error("Invalid JSON config (syntax error).");
          }
          if (!isPlainObject(parsed)) {
            throw new Error("JSON config root must be an object.");
          }
          rootObj = { ...parsed };
        } else {
          rootObj = {};
        }

        let mcpServers: Record<string, unknown>;
        if (Object.hasOwn(rootObj, "mcpServers") && rootObj.mcpServers !== undefined) {
          if (!isPlainObject(rootObj.mcpServers)) {
            throw new Error("Field 'mcpServers' must be a JSON object.");
          }
          mcpServers = { ...rootObj.mcpServers };
        } else {
          mcpServers = {};
        }

        mcpServers.headrace = target.claudeShape
          ? {
              type: "stdio",
              command: binPath,
              args: [...desiredArgs],
              env: {},
            }
          : {
              command: binPath,
              args: [...desiredArgs],
            };

        rootObj.mcpServers = mcpServers;
        nextContent = `${JSON.stringify(rootObj, null, 2)}\n`;
      } else {
        nextContent = updateCodexConfigToml(existingText ?? "", {
          binPath,
          args: desiredArgs,
        });
      }

      let backupPath: string | undefined;
      if (existingBytes !== undefined) {
        backupPath = writePrivateBackup(target.absolutePath, existingBytes, epochSec);
      }

      writeTextAtomicPrivate(target.absolutePath, nextContent, resolvedHome);
      const after = auditTargetDescriptor(target, resolvedHome);

      results.push({
        harness: target.harness,
        displayPath: target.displayPath,
        action: "updated",
        ...(backupPath ? { backupPath } : {}),
        statusBefore: before.status,
        statusAfter: after.status,
      });
    } catch (err) {
      results.push({
        harness: target.harness,
        displayPath: target.displayPath,
        action: "error",
        statusBefore: before.status,
        statusAfter: before.status,
        error: sanitizeAuditError(err instanceof Error ? err.message : String(err), resolvedHome),
      });
    }
  }

  return {
    dryRun,
    appliedAt: new Date(nowMs).toISOString(),
    binPath,
    results,
  };
}

function deriveHomeDirsFromReport(report: HarnessAuditReport): string[] {
  const dirs = new Set<string>();
  dirs.add(path.resolve(os.homedir()));
  for (const entry of report.entries) {
    if (entry.displayPath.startsWith("~/") && entry.absolutePath) {
      const rel = entry.displayPath.slice(2).split("/").join(path.sep);
      const suffix = `${path.sep}${rel}`;
      const normalizedAbs = path.resolve(entry.absolutePath);
      if (normalizedAbs.endsWith(suffix)) {
        const candidate = normalizedAbs.slice(0, -suffix.length);
        if (candidate && candidate !== "/") {
          dirs.add(candidate);
        }
      }
    }
  }
  return [...dirs].sort((a, b) => b.length - a.length);
}

function escapeRegexLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function getHostOsUsername(): string | undefined {
  try {
    const username = os.userInfo().username?.trim();
    if (username && username.length >= 3) {
      return username;
    }
  } catch {
    // Container/sandbox environments may lack /etc/passwd entries for os.userInfo().
  }
  return undefined;
}

const REDACTION_PLACEHOLDER_REGEX = /\[(?:REDACTED|redacted(?:-[a-z0-9_-]+)?)\]/g;
const PROFILE_UUID_REGEX =
  /(?<![A-Za-z0-9])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![A-Za-z0-9])/gi;
const PROFILE_OPAQUE_ID_REGEX =
  /(?<![A-Za-z0-9])(?:acct|account|org|user|sub|cus|proj|sess)_[A-Za-z0-9_-]{6,}(?![A-Za-z0-9])/gi;
const PROFILE_HEADRACE_TOKEN_REGEX = /(?<![A-Za-z0-9])(?:hrgw|hr)_[A-Za-z0-9_-]{8,}/gi;
const PROFILE_API_TOKEN_REGEX =
  /(?<![A-Za-z0-9])(?:eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}|sk-(?:ant|proj|live|test)?-?[A-Za-z0-9_-]{8,}|(?:sk|rk)_(?:live|test)_[A-Za-z0-9_-]{6,}|gh[pousr]_[A-Za-z0-9]{12,}|github_pat_[A-Za-z0-9_]{12,}|AIza[0-9A-Za-z_-]{16,}|xox[baprs]-[A-Za-z0-9-]{8,}|xai-[A-Za-z0-9]{16,}|(?:gsk|hf)_[A-Za-z0-9]{16,}|ya29\.[A-Za-z0-9_-]{16,}|(?:AKIA|ASIA)[0-9A-Z]{16}(?![A-Za-z0-9]))/gi;
const INLINE_CLAUDE_PROFILE_SEGMENT_REGEX = /(\.?claude-account)([^/\s'"`]+)/gi;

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

function redactOsUsernameInText(
  text: string,
  username: string | undefined,
  force: boolean,
): string {
  if (!text || !username || username.length < 3) return text;
  if (!force && RESERVED_NON_USERNAME_TOKENS.has(username.toLowerCase())) {
    return text;
  }
  const userRegex = new RegExp(escapeRegexLiteral(username), "gi");
  return replaceOutsideRedactionPlaceholders(text, (segment) =>
    segment.replace(userRegex, "[redacted-user]"),
  );
}

function applyProfileSuffixPatterns(suffix: string, osUsername: string | undefined): string {
  let out = suffix
    .replace(PROFILE_HEADRACE_TOKEN_REGEX, "[REDACTED]")
    .replace(PROFILE_API_TOKEN_REGEX, "[REDACTED]")
    .replace(STANDALONE_HEX_TOKEN_INLINE_REGEX, "[REDACTED]")
    .replace(PROFILE_UUID_REGEX, "[redacted-id]")
    .replace(PROFILE_OPAQUE_ID_REGEX, "[redacted-id]");

  if (osUsername && osUsername.length >= 3) {
    const boundaryUserRegex = new RegExp(
      `(?<![A-Za-z0-9])${escapeRegexLiteral(osUsername)}(?![A-Za-z0-9])`,
      "gi",
    );
    out = replaceOutsideRedactionPlaceholders(out, (segment) =>
      segment.replace(boundaryUserRegex, "[redacted-user]"),
    );
  }
  return out;
}

function scrubTextForSafeProjection(
  text: string,
  homeDirs: readonly string[],
  opts?: { osUsername?: string; forceRedactUsername?: boolean },
): string {
  let out = text;
  for (const dir of homeDirs) {
    out = redactLocalPathsInTelemetryText(out, dir);
  }
  const tmpDir = path.resolve(os.tmpdir());
  if (tmpDir && tmpDir !== "/" && tmpDir.length > 1) {
    out = out.split(tmpDir).join("[redacted-tmp]");
  }
  out = out.replace(
    INLINE_CLAUDE_PROFILE_SEGMENT_REGEX,
    (_m, prefix: string, suffix: string) =>
      `${prefix}${applyProfileSuffixPatterns(suffix, opts?.osUsername)}`,
  );
  out = scrubSensitiveTelemetryText(out);
  out = redactSetupSecrets(out);
  out = redactOsUsernameInText(out, opts?.osUsername, opts?.forceRedactUsername === true);
  return out;
}

function scrubProfileSuffixForSafeProjection(
  suffix: string,
  homeDirs: readonly string[],
  osUsername: string | undefined,
): string {
  const out = applyProfileSuffixPatterns(suffix, osUsername);
  return scrubTextForSafeProjection(out, homeDirs, {
    osUsername,
    forceRedactUsername: true,
  });
}

const CLAUDE_ACCOUNT_DISPLAY_PATH_REGEX = /^~\/\.claude-account([^/]+)\/\.claude\.json$/;

function scrubDisplayPathForSafeProjection(
  displayPath: string,
  homeDirs: readonly string[],
  osUsername: string | undefined,
): string {
  const profileMatch = CLAUDE_ACCOUNT_DISPLAY_PATH_REGEX.exec(displayPath);
  if (profileMatch && profileMatch[1] !== undefined) {
    const safeSuffix = scrubProfileSuffixForSafeProjection(profileMatch[1], homeDirs, osUsername);
    return `~/.claude-account${safeSuffix}/.claude.json`;
  }
  return scrubTextForSafeProjection(displayPath, homeDirs, { osUsername });
}

function scrubProfileLabelForSafeProjection(
  profileLabel: string,
  homeDirs: readonly string[],
  osUsername: string | undefined,
): string {
  if (profileLabel === "settings-readonly") {
    return profileLabel;
  }
  if (profileLabel.startsWith("claude-account")) {
    const suffix = profileLabel.slice("claude-account".length);
    if (!suffix) return "claude-account";
    const safeSuffix = scrubProfileSuffixForSafeProjection(suffix, homeDirs, osUsername);
    return `claude-account${safeSuffix}`;
  }
  return scrubProfileSuffixForSafeProjection(profileLabel, homeDirs, osUsername);
}

export function projectSafeHarnessAudit(report: HarnessAuditReport): SafeHarnessAuditReport {
  const homeDirs = deriveHomeDirsFromReport(report);
  const osUsername = getHostOsUsername();

  return {
    schemaVersion: 1,
    auditedAt: report.auditedAt,
    entries: report.entries.map((entry) => {
      const safeDisplayPath = scrubDisplayPathForSafeProjection(
        entry.displayPath,
        homeDirs,
        osUsername,
      );
      const safeProfileLabel = entry.profileLabel
        ? scrubProfileLabelForSafeProjection(entry.profileLabel, homeDirs, osUsername)
        : undefined;
      const safeArgs = entry.args
        ? sanitizeArgsForOutput(entry.args)?.map((a) =>
            scrubTextForSafeProjection(a, homeDirs, { osUsername }),
          )
        : undefined;
      const safeError = entry.error
        ? scrubTextForSafeProjection(entry.error, homeDirs, { osUsername })
        : undefined;

      return {
        harness: entry.harness,
        ...(safeProfileLabel ? { profileLabel: safeProfileLabel } : {}),
        displayPath: safeDisplayPath,
        installed: entry.installed,
        status: entry.status,
        ...(safeArgs ? { args: safeArgs } : {}),
        secretReasons: [...entry.secretReasons],
        ...(safeError ? { error: safeError } : {}),
        binaryConfigured: Boolean(entry.command && entry.command.trim().length > 0),
      };
    }),
    summary: { ...report.summary },
  };
}
