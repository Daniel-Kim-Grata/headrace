import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import {
  type AccountRecord,
  type EffortLevel,
  type QuotaSnapshot,
  type QuotaWindowKind,
  assertSafeConfigDir,
  normalizePoolId,
  parseLimitRetryAfterMs,
  redactPotentialSecrets,
  resolveModelQuotaPool,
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
import { parseAgyUsagePayload } from "./parsers.js";
import type {
  AdapterErrorSignal,
  AdapterExecutionResult,
  CompletionRequest,
  CompletionResponse,
  CompletionStreamCallbacks,
  ProviderAdapter,
  QuotaProbeResult,
} from "./types.js";

const MAX_CLI_STREAM_BYTES = 4 * 1024 * 1024; // 4 MiB
export const MAX_AGY_ARGV_PROMPT_BYTES = 64 * 1024; // 64 KiB safe single-arg bound across macOS/Linux
const POST_EXIT_QUIET_MS = 500;
const POST_EXIT_MAX_WAIT_MS = 3_000;

const EFFORT_ORDER: readonly EffortLevel[] = ["none", "low", "medium", "high", "xhigh", "max"];
const MODEL_EFFORT_SUFFIX_REGEX = /^(.*)-(low|medium|high|xhigh|max)$/i;

function bareModelSlug(modelId: string): string {
  const slashIdx = modelId.lastIndexOf("/");
  return (slashIdx >= 0 ? modelId.slice(slashIdx + 1) : modelId).trim().toLowerCase();
}

function effortIndex(level: unknown): number {
  if (typeof level !== "string") return -1;
  return EFFORT_ORDER.indexOf(level.trim().toLowerCase() as EffortLevel);
}

function isAgyEffortUnsupportedModel(slug: string): boolean {
  return slug.startsWith("gemini-pro-orchestrator") || slug === "orchestrator";
}

/**
 * Clamps a requested reasoning effort and/or account `effortCap` to the valid effort
 * range accepted by `agy` for the target model so invalid effort flags are never rejected:
 * - `gemini-pro-orchestrator*`: effort unsupported (returns `undefined`)
 * - `gemini-4-carbon*`: clamped to `[low, high]`
 * - `claude-*-5-5*` / `claude-*-5.5*`: clamped to `[low, high]`
 * - Other `gemini-*` models (`gemini-4-neon*`, `gemini-helium*`, `gemini-4-hydrogen*`): clamped to `[low, xhigh]`
 * Returns `undefined` when neither `requestedEffort` nor `effortCap` is configured.
 */
export function clampAgyEffort(
  modelId: string,
  requestedEffort?: EffortLevel,
  effortCap?: EffortLevel,
): EffortLevel | undefined {
  const slug = bareModelSlug(modelId);
  if (isAgyEffortUnsupportedModel(slug)) {
    return undefined;
  }

  const reqIdx = effortIndex(requestedEffort);
  const capIdx = effortIndex(effortCap);
  let targetIdx: number;
  if (reqIdx >= 0 && capIdx >= 0) {
    targetIdx = Math.min(reqIdx, capIdx);
  } else if (reqIdx >= 0) {
    targetIdx = reqIdx;
  } else if (capIdx >= 0) {
    targetIdx = capIdx;
  } else {
    return undefined;
  }

  let modelMinIdx = 0;
  let modelMaxIdx = EFFORT_ORDER.length - 1;
  if (
    (slug.startsWith("gemini-") && slug.includes("carbon")) ||
    (slug.startsWith("claude-") && /(?:^|[-_.])5[-.]5(?:$|[-_.])/.test(slug))
  ) {
    modelMinIdx = EFFORT_ORDER.indexOf("low");
    modelMaxIdx = EFFORT_ORDER.indexOf("high");
  } else if (slug.startsWith("gemini-") || slug.includes("gemini")) {
    modelMinIdx = EFFORT_ORDER.indexOf("low");
    modelMaxIdx = EFFORT_ORDER.indexOf("xhigh");
  }

  return EFFORT_ORDER[Math.max(modelMinIdx, Math.min(targetIdx, modelMaxIdx))];
}

/**
 * Resolves the `--model` and optional `--effort` flags for `agy` so an effort-suffixed
 * model ID (e.g. `gemini-4-neon-high`, `claude-opus-5-5-high`) never conflicts with `--effort`:
 * - If the suffixed effort already matches the clamped effort (or is within `effortCap` when no
 *   explicit `requestedEffort` was provided), omits `--effort`.
 * - If a different effort is required (e.g. explicit `requestedEffort` or lower `effortCap`),
 *   rewrites to the base model slug (e.g. `gemini-4-neon`) + `--effort <clamped>`.
 */
export function resolveAgyModelAndEffort(
  safeModel: string,
  requestedEffort?: EffortLevel,
  effortCap?: EffortLevel,
): { model: string; effort?: EffortLevel } {
  const clamped = clampAgyEffort(safeModel, requestedEffort, effortCap);
  if (!clamped) {
    return { model: safeModel };
  }

  const suffixMatch = MODEL_EFFORT_SUFFIX_REGEX.exec(safeModel);
  if (suffixMatch?.[1] && suffixMatch[2]) {
    const baseModel = suffixMatch[1];
    const embeddedEffort = suffixMatch[2].toLowerCase() as EffortLevel;
    const embeddedIdx = effortIndex(embeddedEffort);
    const clampedIdx = effortIndex(clamped);

    if (embeddedEffort === clamped) {
      return { model: safeModel };
    }
    if (requestedEffort === undefined && embeddedIdx >= 0 && embeddedIdx <= clampedIdx) {
      return { model: safeModel };
    }
    return { model: baseModel, effort: clamped };
  }

  return { model: safeModel, effort: clamped };
}

/**
 * Encodes a user turn as an `agy --input-format stream-json` NDJSON line.
 */
export function buildAgyStreamInputLine(prompt: string): string {
  return `${JSON.stringify({ event: "user", message: { role: "user", content: prompt } })}\n`;
}

/**
 * Builds validated `agy` non-interactive CLI arguments (`--output-format`,
 * `--disable-slash-commands`, `--no-server`, `--model`, optional non-conflicting `--effort`,
 * and either `-p=<prompt>` bound directly to the flag or `--input-format stream-json`).
 */
export function buildAgyArgs(options: {
  model: string;
  outputFormat: "json" | "stream-json";
  prompt?: string;
  inputFormat?: "text" | "stream-json";
  effort?: EffortLevel;
  effortCap?: EffortLevel;
}): string[] {
  const safeModel = assertSafeModelId(options.model);
  const resolved = resolveAgyModelAndEffort(safeModel, options.effort, options.effortCap);

  if (options.inputFormat === "stream-json") {
    const args = [
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--disable-slash-commands",
      "--no-server",
      "--model",
      resolved.model,
    ];
    if (resolved.effort) {
      args.push("--effort", resolved.effort);
    }
    return args;
  }

  if (typeof options.prompt !== "string" || options.prompt.length === 0) {
    throw new Error("Agy CLI prompt must be a non-empty string when using -p mode.");
  }

  const args = [
    "--output-format",
    options.outputFormat,
    "--disable-slash-commands",
    "--no-server",
    "--model",
    resolved.model,
  ];
  if (resolved.effort) {
    args.push("--effort", resolved.effort);
  }
  // Attach prompt directly via `-p=<prompt>` after all options so Go's flag parser never
  // consumes a subsequent flag or misparses prompts starting with `-`.
  args.push(`-p=${options.prompt}`);
  return args;
}

export interface ParsedAgyJsonOutput {
  status?: string;
  content: string;
  promptTokens: number;
  completionTokens: number;
  isError: boolean;
  errorText?: string;
  errorCode?: string;
  httpStatus?: number;
  retryAfterMs?: number;
  resetsAt?: string;
  windowKind?: QuotaWindowKind;
  poolId?: string;
  structuredEnvelope: boolean;
}

function asRecord(val: unknown): Record<string, unknown> | undefined {
  return val && typeof val === "object" && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : undefined;
}

function extractUsageTokens(usageRaw: unknown): {
  promptTokens: number;
  completionTokens: number;
} {
  const usage = asRecord(usageRaw);
  if (!usage) return { promptTokens: 0, completionTokens: 0 };
  const rawIn =
    usage.input_tokens ?? usage.inputTokens ?? usage.prompt_tokens ?? usage.promptTokens;
  const rawOut =
    usage.output_tokens ?? usage.outputTokens ?? usage.completion_tokens ?? usage.completionTokens;
  const promptTokens = typeof rawIn === "number" && Number.isFinite(rawIn) && rawIn > 0 ? rawIn : 0;
  const completionTokens =
    typeof rawOut === "number" && Number.isFinite(rawOut) && rawOut > 0 ? rawOut : 0;
  return { promptTokens: Math.floor(promptTokens), completionTokens: Math.floor(completionTokens) };
}

function extractTextFromField(raw: unknown): string | undefined {
  if (typeof raw === "string") return raw;
  const obj = asRecord(raw);
  if (obj) {
    if (typeof obj.text === "string") return obj.text;
    if (typeof obj.content === "string") return obj.content;
    if (typeof obj.response === "string") return obj.response;
  }
  if (Array.isArray(raw)) {
    const parts: string[] = [];
    for (const item of raw) {
      if (typeof item === "string") {
        parts.push(item);
      } else {
        const rec = asRecord(item);
        if (rec && typeof rec.text === "string") parts.push(rec.text);
      }
    }
    if (parts.length > 0) return parts.join("");
  }
  return undefined;
}

function normalizePoolHint(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const lower = raw.trim().toLowerCase();
  if (!lower) return undefined;
  if (lower === "gemini" || lower.startsWith("gemini-")) return "gemini";
  if (lower === "3p" || lower.startsWith("3p-")) return "3p";
  return normalizePoolId(lower);
}

function inferWindowKindFromText(text: string): QuotaWindowKind | undefined {
  const lower = text.toLowerCase();
  if (/\b(?:weekly|7d|7-day|seven_day)\b/.test(lower) || lower.includes("-weekly")) {
    return "weekly";
  }
  if (/\b(?:5h|5-hour|five_hour|burst_5h|burst|session)\b/.test(lower) || lower.includes("-5h")) {
    return "burst_5h";
  }
  if (/\b(?:daily|24h)\b/.test(lower)) return "daily";
  if (/\b(?:monthly|30d)\b/.test(lower)) return "monthly";
  return undefined;
}

function inferPoolIdFromText(text: string): string | undefined {
  const lower = text.toLowerCase();
  const mentions3p =
    /\b3p\b/.test(lower) ||
    lower.includes("3p-5h") ||
    lower.includes("3p-weekly") ||
    lower.includes("claude and gpt") ||
    lower.includes("third-party") ||
    lower.includes("third party");
  const mentionsGemini =
    lower.includes("gemini-5h") ||
    lower.includes("gemini-weekly") ||
    lower.includes("gemini pool") ||
    lower.includes("gemini models") ||
    lower.includes("gemini quota");

  if (mentions3p && !mentionsGemini) return "3p";
  if (mentionsGemini && !mentions3p) return "gemini";
  return undefined;
}

function parseTimestampToIso(raw: unknown): string | undefined {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0 && raw < 1e14) {
    const ms = raw >= 1e12 ? raw : raw * 1000;
    return new Date(ms).toISOString();
  }
  if (typeof raw === "string" && raw.trim()) {
    const trimmed = raw.trim();
    if (/^\d{9,13}$/.test(trimmed)) {
      const n = Number(trimmed);
      if (Number.isFinite(n) && n > 0) {
        return new Date(n >= 1e12 ? n : n * 1000).toISOString();
      }
    }
    const ms = Date.parse(trimmed);
    if (Number.isFinite(ms)) return new Date(ms).toISOString();
  }
  return undefined;
}

function parseErrorMetadata(obj: Record<string, unknown>): {
  errorText?: string;
  errorCode?: string;
  httpStatus?: number;
  retryAfterMs?: number;
  resetsAt?: string;
  windowKind?: QuotaWindowKind;
  poolId?: string;
} {
  const errObj = asRecord(obj.error);
  const errorText =
    typeof obj.error === "string" && obj.error.trim()
      ? obj.error.trim()
      : typeof errObj?.message === "string" && errObj.message.trim()
        ? errObj.message.trim()
        : typeof obj.error_message === "string" && obj.error_message.trim()
          ? obj.error_message.trim()
          : typeof obj.message === "string" && obj.message.trim()
            ? obj.message.trim()
            : undefined;

  const rawCode = errObj?.code ?? errObj?.type ?? obj.code ?? obj.error_code;
  const errorCode =
    typeof rawCode === "string" && rawCode.trim()
      ? rawCode.trim()
      : typeof rawCode === "number" && Number.isFinite(rawCode)
        ? String(rawCode)
        : undefined;

  const rawStatus =
    errObj?.httpStatus ??
    errObj?.http_status ??
    errObj?.status ??
    obj.httpStatus ??
    obj.http_status ??
    obj.statusCode ??
    obj.status_code;
  const httpStatus =
    typeof rawStatus === "number" &&
    Number.isInteger(rawStatus) &&
    rawStatus >= 100 &&
    rawStatus < 600
      ? rawStatus
      : undefined;

  const rawRetryMs =
    errObj?.retryAfterMs ?? errObj?.retry_after_ms ?? obj.retryAfterMs ?? obj.retry_after_ms;
  const rawRetrySec =
    errObj?.retryAfter ?? errObj?.retry_after ?? obj.retryAfter ?? obj.retry_after;
  let retryAfterMs: number | undefined;
  if (typeof rawRetryMs === "number" && Number.isFinite(rawRetryMs) && rawRetryMs > 0) {
    retryAfterMs = Math.round(rawRetryMs);
  } else if (typeof rawRetrySec === "number" && Number.isFinite(rawRetrySec) && rawRetrySec > 0) {
    retryAfterMs = Math.round(rawRetrySec * 1000);
  }

  const resetsAt = parseTimestampToIso(
    errObj?.resetsAt ??
      errObj?.resets_at ??
      errObj?.reset_time ??
      obj.resetsAt ??
      obj.resets_at ??
      obj.reset_time,
  );

  const rawWindow = errObj?.window ?? errObj?.windowKind ?? obj.window ?? obj.windowKind;
  const windowKind = typeof rawWindow === "string" ? inferWindowKindFromText(rawWindow) : undefined;

  const poolId =
    normalizePoolHint(errObj?.poolId ?? errObj?.pool_id ?? errObj?.pool ?? errObj?.bucket) ??
    normalizePoolHint(obj.poolId ?? obj.pool_id ?? obj.pool ?? obj.bucket);

  return {
    ...(errorText ? { errorText } : {}),
    ...(errorCode ? { errorCode } : {}),
    ...(httpStatus !== undefined ? { httpStatus } : {}),
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    ...(resetsAt ? { resetsAt } : {}),
    ...(windowKind ? { windowKind } : {}),
    ...(poolId ? { poolId } : {}),
  };
}

function tryParseJsonObject(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const val = JSON.parse(trimmed);
    return asRecord(val) ?? null;
  } catch {
    // Scan from the last JSON-like line upwards to tolerate leading CLI log lines.
    const lines = trimmed.split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = (lines[i] ?? "").trim();
      if (!line.startsWith("{") || !line.endsWith("}")) continue;
      try {
        const val = JSON.parse(line);
        const rec = asRecord(val);
        if (rec) return rec;
      } catch {
        // Continue scanning.
      }
    }
    return null;
  }
}

function hasPresentErrorField(obj: Record<string, unknown>): boolean {
  if (obj.error === undefined || obj.error === null) return false;
  if (typeof obj.error === "string") return obj.error.trim().length > 0;
  return true;
}

/**
 * Parses `agy --output-format json -p=<prompt>` stdout payloads (`{ status, response, usage, error }`)
 * into normalized assistant text, token usage, and structured error metadata.
 */
export function parseAgyJsonOutput(stdout: string): ParsedAgyJsonOutput {
  const trimmed = stdout.trim();
  if (!trimmed) {
    return {
      content: "",
      promptTokens: 0,
      completionTokens: 0,
      isError: false,
      structuredEnvelope: false,
    };
  }

  const parsed = tryParseJsonObject(trimmed);
  if (!parsed) {
    return {
      content: trimmed,
      promptTokens: 0,
      completionTokens: 0,
      isError: false,
      structuredEnvelope: false,
    };
  }

  const nestedResult =
    typeof parsed.event === "string" &&
    parsed.event.trim().toLowerCase() === "result" &&
    asRecord(parsed.result)
      ? asRecord(parsed.result)
      : undefined;
  const envelope = nestedResult ?? parsed;

  const status = typeof envelope.status === "string" ? envelope.status.trim() : undefined;
  const statusUpper = status?.toUpperCase();
  const isErrorStatus =
    statusUpper !== undefined &&
    statusUpper !== "SUCCESS" &&
    statusUpper !== "OK" &&
    statusUpper !== "COMPLETED";
  const isError = isErrorStatus || envelope.is_error === true || hasPresentErrorField(envelope);

  const content =
    extractTextFromField(envelope.response) ??
    extractTextFromField(envelope.result) ??
    extractTextFromField(envelope.text) ??
    extractTextFromField(envelope.content) ??
    "";
  const { promptTokens, completionTokens } = extractUsageTokens(envelope.usage);
  const errMeta = isError ? parseErrorMetadata(envelope) : {};

  return {
    ...(status ? { status } : {}),
    content: isError ? "" : content,
    promptTokens,
    completionTokens,
    isError,
    ...errMeta,
    ...(isError && !errMeta.errorText
      ? {
          errorText: status
            ? `Antigravity CLI returned status '${status}'.`
            : "Antigravity CLI reported an error.",
        }
      : {}),
    structuredEnvelope: true,
  };
}

export interface ParsedAgyStreamEvent {
  kind: "start" | "delta" | "done" | "error" | "ignore";
  id?: string;
  model?: string;
  delta?: string;
  response?: string;
  promptTokens?: number;
  completionTokens?: number;
  errorText?: string;
  errorCode?: string;
  httpStatus?: number;
  retryAfterMs?: number;
  resetsAt?: string;
  windowKind?: QuotaWindowKind;
  poolId?: string;
}

/**
 * Parses a single NDJSON line from `agy --output-format stream-json`.
 * Supports both real `agy 1.6.5` `event`-discriminated envelopes (`init`, `step_update`,
 * `command_result`, `result` with nested `result` object, `error`) and legacy `type`-based shapes.
 */
export function parseAgyStreamLine(line: string): ParsedAgyStreamEvent {
  const trimmed = line.trim();
  if (!trimmed) return { kind: "ignore" };
  let raw: unknown;
  try {
    raw = JSON.parse(trimmed);
  } catch {
    return { kind: "ignore" };
  }
  const obj = asRecord(raw);
  if (!obj) return { kind: "ignore" };

  const eventName = typeof obj.event === "string" ? obj.event.trim().toLowerCase() : "";
  const type = eventName || (typeof obj.type === "string" ? obj.type.trim().toLowerCase() : "");
  const initObj = asRecord(obj.init);
  const resultObj = eventName === "result" ? asRecord(obj.result) : undefined;
  const envelope = resultObj ?? obj;

  const statusUpper =
    typeof envelope.status === "string" ? envelope.status.trim().toUpperCase() : "";
  const idCandidates = [
    obj.conversation_id,
    resultObj?.conversation_id,
    obj.id,
    resultObj?.id,
    obj.session_id,
  ];
  let id: string | undefined;
  for (const cand of idCandidates) {
    if (typeof cand === "string" && cand.trim()) {
      id = cand.trim();
      break;
    }
  }
  const modelCandidates = [obj.model, initObj?.model, resultObj?.model];
  let model: string | undefined;
  for (const cand of modelCandidates) {
    if (typeof cand === "string" && cand.trim()) {
      model = cand.trim();
      break;
    }
  }
  const usageRaw = resultObj?.usage ?? obj.usage;
  const usage = usageRaw ? extractUsageTokens(usageRaw) : undefined;

  if (eventName === "command_result") {
    return { kind: "ignore" };
  }

  // Real `agy 1.6.5` incremental step update event (`event: "step_update"`)
  if (eventName === "step_update") {
    const stepObj = asRecord(obj.step_update) ?? asRecord(obj.step) ?? obj;
    const stepDelta =
      typeof stepObj.text_delta === "string"
        ? stepObj.text_delta
        : typeof stepObj.textDelta === "string"
          ? stepObj.textDelta
          : typeof obj.text_delta === "string"
            ? obj.text_delta
            : typeof obj.textDelta === "string"
              ? obj.textDelta
              : undefined;
    if (stepDelta !== undefined && stepDelta.length > 0) {
      return {
        kind: "delta",
        ...(id ? { id } : {}),
        ...(model ? { model } : {}),
        delta: stepDelta,
        ...(usage ? usage : {}),
      };
    }
    if (usage && (usage.promptTokens > 0 || usage.completionTokens > 0)) {
      return { kind: "ignore", ...usage };
    }
    return { kind: "ignore" };
  }

  if (
    type === "error" ||
    envelope.is_error === true ||
    hasPresentErrorField(envelope) ||
    (statusUpper !== "" &&
      statusUpper !== "SUCCESS" &&
      statusUpper !== "OK" &&
      statusUpper !== "COMPLETED")
  ) {
    const errMeta = parseErrorMetadata(envelope);
    return {
      kind: "error",
      ...(id ? { id } : {}),
      ...(model ? { model } : {}),
      ...errMeta,
      errorText:
        errMeta.errorText ?? `Antigravity stream error (${statusUpper || type || "unknown"}).`,
    };
  }

  if (type === "init" || type === "start" || type === "session" || type === "message_start") {
    return { kind: "start", ...(id ? { id } : {}), ...(model ? { model } : {}) };
  }

  // OpenAI-like chunk shape inside stream-json
  if (Array.isArray(obj.choices)) {
    const first = asRecord(obj.choices[0]);
    const deltaObj = asRecord(first?.delta);
    const deltaText = typeof deltaObj?.content === "string" ? deltaObj.content : undefined;
    if (deltaText) {
      return {
        kind: "delta",
        ...(id ? { id } : {}),
        ...(model ? { model } : {}),
        delta: deltaText,
        ...(usage ? usage : {}),
      };
    }
  }

  // Anthropic-like content_block_delta or generic delta/chunk event
  if (
    type === "delta" ||
    type === "text_delta" ||
    type === "content_delta" ||
    type === "content_block_delta" ||
    type === "chunk" ||
    type === "assistant_delta" ||
    type === "message_delta"
  ) {
    const deltaText =
      extractTextFromField(obj.delta) ??
      extractTextFromField(obj.text) ??
      extractTextFromField(obj.content);
    if (deltaText !== undefined && deltaText.length > 0) {
      return {
        kind: "delta",
        ...(id ? { id } : {}),
        ...(model ? { model } : {}),
        delta: deltaText,
        ...(usage ? usage : {}),
      };
    }
    if (usage && (usage.promptTokens > 0 || usage.completionTokens > 0)) {
      return { kind: "ignore", ...usage };
    }
    return { kind: "ignore" };
  }

  // Final result/done/complete envelope (supports both nested `obj.result` and flat `obj`)
  if (
    type === "result" ||
    type === "done" ||
    type === "complete" ||
    type === "final" ||
    type === "response" ||
    statusUpper === "SUCCESS" ||
    statusUpper === "OK" ||
    statusUpper === "COMPLETED"
  ) {
    const responseText =
      extractTextFromField(envelope.response) ??
      (resultObj ? undefined : extractTextFromField(obj.result)) ??
      extractTextFromField(envelope.text) ??
      extractTextFromField(envelope.content);
    return {
      kind: "done",
      ...(id ? { id } : {}),
      ...(model ? { model } : {}),
      ...(responseText !== undefined ? { response: responseText } : {}),
      ...(usage ? usage : {}),
    };
  }

  // Assistant/message event containing incremental or block text
  if (type === "assistant" || type === "message") {
    const msg = asRecord(obj.message);
    const deltaText =
      extractTextFromField(obj.delta) ??
      extractTextFromField(obj.text) ??
      extractTextFromField(obj.content) ??
      extractTextFromField(msg?.content);
    if (deltaText !== undefined && deltaText.length > 0) {
      return {
        kind: "delta",
        ...(id ? { id } : {}),
        ...(model ? { model } : {}),
        delta: deltaText,
        ...(usage ? usage : {}),
      };
    }
  }

  return { kind: "ignore" };
}

function sanitizeAgyErrorText(raw: string): string {
  const scrubbed = scrubSensitiveTelemetryText(redactPotentialSecrets(raw));
  return scrubbed.slice(0, 400);
}

function parseAgyLoginStatus(rawText: string): boolean | null {
  const lower = rawText.toLowerCase();
  if (
    lower.includes("not signed in") ||
    lower.includes("not logged in") ||
    lower.includes("signed out") ||
    lower.includes("unauthenticated")
  ) {
    return false;
  }
  if (
    lower.includes("signed in") ||
    lower.includes("logged in") ||
    lower.includes("authenticated")
  ) {
    return true;
  }
  return null;
}

function buildAgyErrorSignal(
  account: AccountRecord,
  safeModel: string,
  details: {
    message: string;
    code?: string;
    httpStatus?: number;
    retryAfterMs?: number;
    resetsAt?: string;
    windowKind?: QuotaWindowKind;
    poolId?: string;
  },
  nowMs = Date.now(),
): AdapterErrorSignal {
  const cleanMessage = sanitizeAgyErrorText(details.message) || "Antigravity CLI failed.";
  const combinedLower = `${details.code ?? ""} ${details.message}`.toLowerCase();

  let httpStatus = details.httpStatus;
  let code = details.code;

  const isAuthErr =
    httpStatus === 401 ||
    /\b(?:not signed in|not logged in|signed out|unauthenticated|unauthorized|login required|token expired|invalid_grant|authentication required|re-authenticate|run `agy login`|agy login)\b/i.test(
      combinedLower,
    );
  const isQuotaErr =
    httpStatus === 429 ||
    /\b(?:429|resource_exhausted|rate[ _]limit|quota[ _]exceeded|too many requests|limit reached|usage limit|exhausted|weekly limit|5h limit)\b/i.test(
      combinedLower,
    );
  const isInvalidReq =
    /\b(?:invalid model selection|conflicts with --effort|--effort is not supported|has no ["'][^"']+["'] effort|invalid[ _]effort|invalid[ _]request|empty prompt|context_length_exceeded|prompt is too long|maximum context length)\b/i.test(
      combinedLower,
    );
  const isModelUnsupported =
    !isInvalidReq &&
    /\b(?:model[ _]not[ _]found|unsupported model|unknown model|invalid model|does not have access to model)\b/i.test(
      combinedLower,
    );
  const isOutage =
    httpStatus === 503 ||
    httpStatus === 529 ||
    /\b(?:overloaded|service unavailable|bad gateway|503|529)\b/i.test(combinedLower);

  if (httpStatus === undefined) {
    if (isAuthErr) {
      httpStatus = 401;
      code = code ?? "auth_expired";
    } else if (isQuotaErr) {
      httpStatus = 429;
      code = code ?? "rate_limit_exceeded";
    } else if (isInvalidReq) {
      httpStatus = 400;
      code = code ?? "invalid_request";
    } else if (isModelUnsupported) {
      httpStatus = 404;
      code = code ?? "model_not_found";
    } else if (isOutage) {
      httpStatus = 503;
    }
  }

  const windowKind =
    details.windowKind ?? (isQuotaErr ? inferWindowKindFromText(combinedLower) : undefined);

  let resetsAt = details.resetsAt;
  let retryAfterMs = details.retryAfterMs;
  if (!resetsAt && isQuotaErr) {
    const isoMatch = /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})\b/.exec(
      details.message,
    );
    if (isoMatch?.[0]) {
      const parsedMs = Date.parse(isoMatch[0]);
      if (Number.isFinite(parsedMs) && parsedMs > nowMs) {
        resetsAt = new Date(parsedMs).toISOString();
      }
    }
  }
  if (retryAfterMs === undefined && isQuotaErr) {
    retryAfterMs = parseLimitRetryAfterMs(details.message, nowMs);
  }

  let poolId = details.poolId;
  if (!poolId && isQuotaErr) {
    poolId = inferPoolIdFromText(combinedLower) ?? resolveModelQuotaPool(account, safeModel);
    if (!poolId) {
      const slug = bareModelSlug(safeModel);
      if (slug.startsWith("gemini-")) poolId = "gemini";
      else if (slug.startsWith("claude-") || slug.startsWith("gpt-")) poolId = "3p";
    }
  }

  return {
    accountId: account.id,
    provider: account.provider,
    modelId: safeModel,
    ...(httpStatus !== undefined ? { httpStatus } : {}),
    ...(code ? { code: sanitizeAgyErrorText(code).slice(0, 128) } : {}),
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    ...(resetsAt ? { resetsAt } : {}),
    ...(windowKind ? { windowKind } : {}),
    ...(poolId ? { poolId } : {}),
    message: cleanMessage,
  };
}

export interface AgyCliAdapterOptions {
  binary?: string;
  headraceHome?: string;
  timeoutMs?: number;
  streamIdleTimeoutMs?: number;
  maxStreamDurationMs?: number;
}

/**
 * Adapter for the official Google Antigravity CLI (`agy`).
 * Preserves host `HOME` when `account.useHostHome !== false` (for macOS Keychain and
 * `~/.gemini/antigravity-cli`), scrubs ambient provider API keys, clamps `--effort`
 * safely per model family, supports JSON and NDJSON streaming completions, and probes
 * live dual-pool (`gemini` + `3p`) quotas zero-burn via `agy usage --json`.
 */
export class AgyCliAdapter implements ProviderAdapter {
  readonly name = "agy-cli";
  private readonly binary: string;
  private readonly headraceHome?: string;
  private readonly timeoutMs: number;
  private readonly streamIdleTimeoutMs: number;
  private readonly maxStreamDurationMs: number;

  constructor(options: AgyCliAdapterOptions = {}) {
    this.binary = options.binary ?? process.env.HEADRACE_AGY_BIN ?? "agy";
    this.headraceHome = options.headraceHome;
    this.timeoutMs = options.timeoutMs ?? 120_000;
    this.streamIdleTimeoutMs = options.streamIdleTimeoutMs ?? options.timeoutMs ?? 120_000;
    this.maxStreamDurationMs = options.maxStreamDurationMs ?? 30 * 60_000;
  }

  supports(account: AccountRecord): boolean {
    return account.adapterKind === "agy_cli";
  }

  private resolveAgyEnv(account: AccountRecord): NodeJS.ProcessEnv {
    if (account.useHostHome !== false) {
      if (account.configDir) {
        assertSafeConfigDir(account.configDir);
      }
      // Preserves host HOME (for macOS Keychain + ~/.gemini/antigravity-cli) while scrubbing API keys.
      return buildScrubbedCliEnv({});
    }

    const agyHome = account.configDir
      ? assertSafeConfigDir(account.configDir)
      : ensureIsolatedAccountHome(account, "agy", this.headraceHome);
    if (account.configDir) {
      fs.mkdirSync(agyHome, { recursive: true, mode: 0o700 });
    }
    return buildScrubbedCliEnv({
      ...isolatedXdgEnv(agyHome),
      HOME: ensurePrivateCliHome(agyHome),
    });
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

    let env: NodeJS.ProcessEnv;
    try {
      env = this.resolveAgyEnv(account);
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
    if (!prompt.trim()) {
      return {
        ok: false,
        error: {
          accountId: account.id,
          provider: account.provider,
          httpStatus: 400,
          code: "invalid_request",
          modelId: safeModel,
          message: "Antigravity CLI requires a non-empty prompt.",
        },
      };
    }

    const useStreamJsonStdin = Buffer.byteLength(prompt, "utf8") > MAX_AGY_ARGV_PROMPT_BYTES;
    const args = useStreamJsonStdin
      ? buildAgyArgs({
          model: safeModel,
          outputFormat: "stream-json",
          inputFormat: "stream-json",
          effort: request.effort,
          effortCap: account.effortCap,
        })
      : buildAgyArgs({
          model: safeModel,
          outputFormat: "json",
          prompt,
          effort: request.effort,
          effortCap: account.effortCap,
        });

    try {
      const proc = await withEphemeralEmptyCwd((emptyCwd) =>
        spawnCliProcess({
          binary: this.binary,
          args,
          cwd: emptyCwd,
          env,
          ...(useStreamJsonStdin ? { stdinText: buildAgyStreamInputLine(prompt) } : {}),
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
            message: "Antigravity CLI invocation aborted by caller.",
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
            message: `Antigravity CLI timed out after ${this.timeoutMs}ms.`,
          },
        };
      }

      if (proc.stdoutTruncated) {
        return {
          ok: false,
          error: {
            accountId: account.id,
            provider: account.provider,
            httpStatus: 502,
            modelId: safeModel,
            message:
              "Antigravity CLI output was truncated (capture limit reached or still streaming after exit).",
          },
        };
      }

      if (proc.exitCode === 0 && proc.stdout.trim() === "") {
        const stderrParsed = parseAgyJsonOutput(proc.stderr);
        if (stderrParsed.isError && stderrParsed.errorText) {
          return {
            ok: false,
            error: buildAgyErrorSignal(account, safeModel, {
              message: stderrParsed.errorText,
              code: stderrParsed.errorCode,
              httpStatus: stderrParsed.httpStatus,
              retryAfterMs: stderrParsed.retryAfterMs,
              resetsAt: stderrParsed.resetsAt,
              windowKind: stderrParsed.windowKind,
              poolId: stderrParsed.poolId,
            }),
          };
        }
        return {
          ok: false,
          error: {
            accountId: account.id,
            provider: account.provider,
            httpStatus: 502,
            localCode: "empty_response",
            modelId: safeModel,
            message: "Antigravity CLI exited without producing a response.",
          },
        };
      }

      let parsed: ParsedAgyJsonOutput;
      if (useStreamJsonStdin) {
        let accText = "";
        let doneFallback: string | undefined;
        let pTok = 0;
        let cTok = 0;
        let streamErrEv: ParsedAgyStreamEvent | undefined;
        for (const rawLine of proc.stdout.split("\n")) {
          const ev = parseAgyStreamLine(rawLine);
          if (ev.promptTokens && ev.promptTokens > pTok) pTok = ev.promptTokens;
          if (ev.completionTokens && ev.completionTokens > cTok) cTok = ev.completionTokens;
          if (ev.kind === "delta" && ev.delta) accText += ev.delta;
          else if (ev.kind === "done" && ev.response !== undefined && ev.response.length > 0) {
            doneFallback = ev.response;
          } else if (ev.kind === "error") {
            streamErrEv = ev;
          }
        }
        parsed = streamErrEv
          ? {
              content: "",
              promptTokens: pTok,
              completionTokens: cTok,
              isError: true,
              errorText: streamErrEv.errorText,
              errorCode: streamErrEv.errorCode,
              httpStatus: streamErrEv.httpStatus,
              retryAfterMs: streamErrEv.retryAfterMs,
              resetsAt: streamErrEv.resetsAt,
              windowKind: streamErrEv.windowKind,
              poolId: streamErrEv.poolId,
              structuredEnvelope: true,
            }
          : {
              content: accText || doneFallback || "",
              promptTokens: pTok,
              completionTokens: cTok,
              isError: false,
              structuredEnvelope: true,
            };
      } else {
        parsed = parseAgyJsonOutput(proc.stdout);
      }
      if (proc.exitCode !== 0 || parsed.isError) {
        const stderrParsed = parseAgyJsonOutput(proc.stderr);
        const rawErrMsg =
          parsed.errorText ??
          (stderrParsed.isError ? stderrParsed.errorText : undefined) ??
          (proc.stderr.trim() ||
            proc.stdout.trim() ||
            `Antigravity CLI exited with code ${proc.exitCode}`);
        return {
          ok: false,
          error: buildAgyErrorSignal(account, safeModel, {
            message: rawErrMsg,
            code: parsed.errorCode ?? stderrParsed.errorCode,
            httpStatus: parsed.httpStatus ?? stderrParsed.httpStatus,
            retryAfterMs: parsed.retryAfterMs ?? stderrParsed.retryAfterMs,
            resetsAt: parsed.resetsAt ?? stderrParsed.resetsAt,
            windowKind: parsed.windowKind ?? stderrParsed.windowKind,
            poolId: parsed.poolId ?? stderrParsed.poolId,
          }),
        };
      }

      const content = parsed.content;
      if (content.trim() === "") {
        return {
          ok: false,
          error: {
            accountId: account.id,
            provider: account.provider,
            httpStatus: 502,
            localCode: "empty_response",
            modelId: safeModel,
            message: "Antigravity CLI produced no assistant response.",
          },
        };
      }

      const promptTokens = parsed.promptTokens || Math.ceil(prompt.length / 4);
      const completionTokens = parsed.completionTokens || Math.ceil(content.length / 4);

      return {
        ok: true,
        response: {
          id: `chatcmpl_agy_${randomUUID().slice(0, 10)}`,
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
          message: sanitizeAgyErrorText(
            `Failed to spawn Antigravity CLI '${this.binary}': ${err instanceof Error ? err.message : String(err)}`,
          ),
        },
      };
    }
  }

  /**
   * Streams incremental NDJSON deltas from `agy -p --output-format stream-json`,
   * emitting `onStart`, `onDelta`, and `onDone` while preserving pre-start failover safety.
   */
  async completeStream(
    account: AccountRecord,
    request: CompletionRequest,
    callbacks: CompletionStreamCallbacks,
    signal?: AbortSignal,
  ): Promise<AdapterExecutionResult> {
    if (signal?.aborted) {
      return {
        ok: false,
        error: {
          accountId: account.id,
          provider: account.provider,
          modelId: request.model,
          aborted: true,
          message: "Antigravity CLI stream aborted by caller before dispatch.",
        },
      };
    }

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

    let env: NodeJS.ProcessEnv;
    try {
      env = this.resolveAgyEnv(account);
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
    if (!prompt.trim()) {
      return {
        ok: false,
        error: {
          accountId: account.id,
          provider: account.provider,
          httpStatus: 400,
          code: "invalid_request",
          modelId: safeModel,
          message: "Antigravity CLI requires a non-empty prompt.",
        },
      };
    }

    const useStreamJsonStdin = Buffer.byteLength(prompt, "utf8") > MAX_AGY_ARGV_PROMPT_BYTES;
    const args = useStreamJsonStdin
      ? buildAgyArgs({
          model: safeModel,
          outputFormat: "stream-json",
          inputFormat: "stream-json",
          effort: request.effort,
          effortCap: account.effortCap,
        })
      : buildAgyArgs({
          model: safeModel,
          outputFormat: "stream-json",
          prompt,
          effort: request.effort,
          effortCap: account.effortCap,
        });

    return withEphemeralEmptyCwd(
      (emptyCwd) =>
        new Promise<AdapterExecutionResult>((resolve) => {
          const useProcessGroup = process.platform !== "win32";
          const child = spawn(this.binary, args, {
            cwd: emptyCwd,
            env,
            detached: useProcessGroup,
            stdio: ["pipe", "pipe", "pipe"],
          });

          child.stdin.on("error", () => {});

          let responseId = `chatcmpl_agy_${randomUUID().slice(0, 10)}`;
          let responseModel = safeModel;
          let started = false;
          let accumulated = "";
          let doneFallbackText: string | undefined;
          let promptTokens = 0;
          let completionTokens = 0;
          let streamErr: ParsedAgyStreamEvent | undefined;
          let stdoutBytes = 0;
          let stdoutTruncated = false;
          let lineBuf = "";
          let stderrText = "";
          let timedOut = false;
          let timeoutReason = "";
          let aborted = false;
          let settled = false;
          let lastStdoutAt = Date.now();
          let exitedAt: number | null = null;
          let hardKillTimer: ReturnType<typeof setTimeout> | null = null;
          let closeGraceTimer: ReturnType<typeof setTimeout> | null = null;
          let idleTimer: ReturnType<typeof setTimeout> | null = null;
          let maxDurationTimer: ReturnType<typeof setTimeout> | null = null;

          const ensureStarted = () => {
            if (started) return;
            started = true;
            callbacks.onStart?.({ id: responseId, model: responseModel });
          };

          const processLine = (line: string) => {
            const ev = parseAgyStreamLine(line);
            if (ev.id) responseId = ev.id;
            if (ev.model) responseModel = ev.model;
            if (ev.promptTokens && ev.promptTokens > promptTokens) promptTokens = ev.promptTokens;
            if (ev.completionTokens && ev.completionTokens > completionTokens) {
              completionTokens = ev.completionTokens;
            }

            if (ev.kind === "delta" && ev.delta) {
              ensureStarted();
              accumulated += ev.delta;
              callbacks.onDelta(ev.delta);
            } else if (ev.kind === "done") {
              if (ev.response !== undefined && ev.response.length > 0) {
                doneFallbackText = ev.response;
              }
            } else if (ev.kind === "error") {
              streamErr = ev;
            }
          };

          const destroyStreams = () => {
            if (!child.stdout.destroyed) child.stdout.destroy();
            if (!child.stderr.destroyed) child.stderr.destroy();
            if (!child.stdin.destroyed) child.stdin.destroy();
          };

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

          const killSafely = () => {
            signalTree("SIGTERM");
            if (!hardKillTimer) {
              hardKillTimer = setTimeout(() => {
                signalTree("SIGKILL");
                destroyStreams();
              }, 1500);
              hardKillTimer.unref();
            }
          };

          const clearAllTimers = () => {
            if (idleTimer) {
              clearTimeout(idleTimer);
              idleTimer = null;
            }
            if (maxDurationTimer) {
              clearTimeout(maxDurationTimer);
              maxDurationTimer = null;
            }
            if (hardKillTimer) {
              clearTimeout(hardKillTimer);
              hardKillTimer = null;
            }
            if (closeGraceTimer) {
              clearTimeout(closeGraceTimer);
              closeGraceTimer = null;
            }
            signal?.removeEventListener("abort", onAbort);
          };

          const resetIdleTimer = () => {
            if (idleTimer) clearTimeout(idleTimer);
            idleTimer = setTimeout(() => {
              if (exitedAt !== null && !aborted) return;
              timedOut = true;
              timeoutReason = `Antigravity CLI stream went idle after ${this.streamIdleTimeoutMs}ms.`;
              killSafely();
            }, this.streamIdleTimeoutMs);
          };

          maxDurationTimer = setTimeout(() => {
            if (exitedAt !== null && !aborted) return;
            timedOut = true;
            timeoutReason = `Antigravity CLI stream exceeded duration cap (${this.maxStreamDurationMs}ms).`;
            killSafely();
          }, this.maxStreamDurationMs);
          resetIdleTimer();

          const onAbort = () => {
            aborted = true;
            killSafely();
          };
          signal?.addEventListener("abort", onAbort, { once: true });

          const settle = (result: AdapterExecutionResult) => {
            if (settled) return;
            settled = true;
            clearAllTimers();
            const pgid = useProcessGroup ? child.pid : undefined;
            void reapProcessGroup(pgid).then(
              () => resolve(result),
              () => resolve(result),
            );
          };

          const finalizeWithExit = (code: number | null) => {
            if (settled) return;
            if (lineBuf.trim()) {
              processLine(lineBuf);
              lineBuf = "";
            }

            if (aborted) {
              settle({
                ok: false,
                error: {
                  accountId: account.id,
                  provider: account.provider,
                  modelId: safeModel,
                  aborted: true,
                  message: "Antigravity CLI stream aborted by caller.",
                },
              });
              return;
            }

            if (timedOut) {
              settle({
                ok: false,
                error: {
                  accountId: account.id,
                  provider: account.provider,
                  httpStatus: 504,
                  modelId: safeModel,
                  message: timeoutReason || "Antigravity CLI stream timed out.",
                },
              });
              return;
            }

            if (stdoutTruncated) {
              settle({
                ok: false,
                error: {
                  accountId: account.id,
                  provider: account.provider,
                  httpStatus: 502,
                  modelId: safeModel,
                  message: "Antigravity CLI stream output exceeded capture limit.",
                },
              });
              return;
            }

            if (streamErr || code !== 0) {
              const stderrParsed = parseAgyJsonOutput(stderrText);
              const errMsg =
                streamErr?.errorText ??
                (stderrParsed.isError ? stderrParsed.errorText : undefined) ??
                (stderrText.trim() || `Antigravity CLI stream exited with code ${code}`);
              settle({
                ok: false,
                error: buildAgyErrorSignal(account, safeModel, {
                  message: errMsg,
                  code: streamErr?.errorCode ?? stderrParsed.errorCode,
                  httpStatus: streamErr?.httpStatus ?? stderrParsed.httpStatus,
                  retryAfterMs: streamErr?.retryAfterMs ?? stderrParsed.retryAfterMs,
                  resetsAt: streamErr?.resetsAt ?? stderrParsed.resetsAt,
                  windowKind: streamErr?.windowKind ?? stderrParsed.windowKind,
                  poolId: streamErr?.poolId ?? stderrParsed.poolId,
                }),
              });
              return;
            }

            // Emit fallback final response text if the CLI only emitted a terminal result event.
            if (!accumulated && doneFallbackText) {
              ensureStarted();
              accumulated = doneFallbackText;
              callbacks.onDelta(doneFallbackText);
            }

            if (accumulated.trim() === "") {
              settle({
                ok: false,
                error: {
                  accountId: account.id,
                  provider: account.provider,
                  httpStatus: 502,
                  localCode: "empty_response",
                  modelId: safeModel,
                  message: "Antigravity CLI stream produced no assistant response.",
                },
              });
              return;
            }

            const finalPromptTokens = promptTokens || Math.ceil(prompt.length / 4);
            const finalCompletionTokens = completionTokens || Math.ceil(accumulated.length / 4);
            const response: CompletionResponse = {
              id: responseId,
              model: responseModel,
              content: accumulated,
              finishReason: "stop",
              usage: {
                promptTokens: finalPromptTokens,
                completionTokens: finalCompletionTokens,
                totalTokens: finalPromptTokens + finalCompletionTokens,
              },
            };
            callbacks.onDone?.(response);
            settle({ ok: true, response });
          };

          child.stdout.on("data", (chunk: Buffer) => {
            lastStdoutAt = Date.now();
            resetIdleTimer();
            if (stdoutBytes >= MAX_CLI_STREAM_BYTES) {
              stdoutTruncated = true;
              return;
            }
            const allowed = Math.min(chunk.length, MAX_CLI_STREAM_BYTES - stdoutBytes);
            stdoutBytes += allowed;
            if (allowed < chunk.length) {
              stdoutTruncated = true;
            }
            lineBuf += chunk.subarray(0, allowed).toString("utf8");
            const lines = lineBuf.split("\n");
            lineBuf = lines.pop() ?? "";
            for (const l of lines) {
              processLine(l);
            }
          });

          child.stderr.on("data", (chunk: Buffer) => {
            if (stderrText.length < 16_384) {
              stderrText += chunk.toString("utf8");
            }
          });

          child.once("error", (err) => {
            settle({
              ok: false,
              error: {
                accountId: account.id,
                provider: account.provider,
                modelId: safeModel,
                message: sanitizeAgyErrorText(
                  `Failed to spawn Antigravity CLI '${this.binary}': ${err.message}`,
                ),
              },
            });
          });

          child.once("exit", (code) => {
            exitedAt = Date.now();
            if (timedOut || aborted) {
              closeGraceTimer = setTimeout(() => {
                signalTree("SIGKILL");
                destroyStreams();
                finalizeWithExit(code);
              }, 150);
              closeGraceTimer.unref();
              return;
            }
            const exitAt = exitedAt;
            const waitForQuiet = () => {
              if (settled) return;
              const now = Date.now();
              const quietFor = now - lastStdoutAt;
              if (quietFor >= POST_EXIT_QUIET_MS || now - exitAt >= POST_EXIT_MAX_WAIT_MS) {
                if (quietFor < POST_EXIT_QUIET_MS) {
                  stdoutTruncated = true;
                }
                destroyStreams();
                finalizeWithExit(code);
                return;
              }
              const untilQuiet = POST_EXIT_QUIET_MS - quietFor;
              const untilCap = POST_EXIT_MAX_WAIT_MS - (now - exitAt);
              closeGraceTimer = setTimeout(
                waitForQuiet,
                Math.max(1, Math.min(untilQuiet, untilCap)),
              );
            };
            closeGraceTimer = setTimeout(waitForQuiet, POST_EXIT_QUIET_MS);
          });

          child.once("close", (code) => {
            finalizeWithExit(code);
          });

          if (useStreamJsonStdin && child.stdin.writable) {
            child.stdin.write(buildAgyStreamInputLine(prompt), "utf8");
          }
          if (!child.stdin.destroyed) {
            child.stdin.end();
          }
        }),
    );
  }

  /**
   * Zero-burn dual-pool quota probe via `agy usage --json` (returning `gemini` + `3p`
   * pool-scoped windows), falling back to `agy login --status` on usage failure so
   * signed-out vs transient-usage errors are clearly distinguished without leaking PII.
   */
  async probeQuota(account: AccountRecord, timeoutMs = 10_000): Promise<QuotaProbeResult> {
    let env: NodeJS.ProcessEnv;
    try {
      env = this.resolveAgyEnv(account);
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }

    try {
      const usageProc = await withEphemeralEmptyCwd((emptyCwd) =>
        spawnCliProcess({
          binary: this.binary,
          args: ["usage", "--json"],
          cwd: emptyCwd,
          env,
          timeoutMs,
        }),
      );

      if (usageProc.aborted) {
        return { ok: false, error: "Antigravity quota probe aborted." };
      }
      if (usageProc.timedOut) {
        return { ok: false, error: `Antigravity quota probe timed out after ${timeoutMs}ms.` };
      }
      if (usageProc.stdoutTruncated) {
        return { ok: false, error: "Antigravity quota probe output was truncated." };
      }

      const rawUsageObj = tryParseJsonObject(usageProc.stdout);
      const usageStatus =
        typeof rawUsageObj?.status === "string" ? rawUsageObj.status.trim().toUpperCase() : "";
      const usageHasError =
        usageProc.exitCode !== 0 ||
        !rawUsageObj ||
        (usageStatus !== "" && usageStatus !== "SUCCESS" && usageStatus !== "OK");

      if (!usageHasError && rawUsageObj) {
        const quota: QuotaSnapshot = parseAgyUsagePayload(rawUsageObj);
        if (quota.windows.length > 0 || usageStatus === "SUCCESS") {
          return { ok: true, quota };
        }
      }

      // Fallback to `agy login --status` to verify auth health vs signed-out state cleanly.
      const loginTimeoutMs = Math.max(1_000, Math.min(timeoutMs, 5_000));
      const loginProc = await withEphemeralEmptyCwd((emptyCwd) =>
        spawnCliProcess({
          binary: this.binary,
          args: ["login", "--status"],
          cwd: emptyCwd,
          env,
          timeoutMs: loginTimeoutMs,
        }),
      );

      const loginCombined = `${loginProc.stdout}\n${loginProc.stderr}`;
      const loginState = parseAgyLoginStatus(loginCombined);

      if (loginState === false) {
        return {
          ok: false,
          error: "Antigravity account is signed out; run `agy login` to re-authenticate.",
        };
      }

      if (loginProc.exitCode === 0 && loginState === true) {
        return {
          ok: true,
          quota: {
            capturedAt: new Date().toISOString(),
            source: "cli_rpc",
            windows: [],
          },
        };
      }

      if (loginProc.exitCode !== 0) {
        return {
          ok: false,
          error: "Antigravity account is signed out; run `agy login` to re-authenticate.",
        };
      }

      const errMeta = rawUsageObj ? parseErrorMetadata(rawUsageObj) : {};
      const errDetail =
        errMeta.errorText ??
        (usageProc.stderr.trim() ||
          `Antigravity usage probe failed (exit code ${usageProc.exitCode}).`);
      return {
        ok: false,
        error: sanitizeAgyErrorText(errDetail),
      };
    } catch (err) {
      return {
        ok: false,
        error: sanitizeAgyErrorText(err instanceof Error ? err.message : String(err)),
      };
    }
  }
}
