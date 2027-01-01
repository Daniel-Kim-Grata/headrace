import fs from "node:fs";
import { lookupModelSpec } from "./benchmarks.js";
import { redactPotentialSecrets } from "./hiveMemory.js";
import { redactLocalPathsInTelemetryText, scrubSensitiveTelemetryText } from "./liveTelemetry.js";
import type { QuotaReservationBook } from "./quotaReservation.js";
import {
  filterWindowsForPool,
  hasPoolScopedQuota,
  normalizePoolId,
  resolveModelQuotaPool,
} from "./quotaWindow.js";
import {
  type HeadraceStore,
  assertNotSymlink,
  readJsonIfExists,
  writeJsonAtomic,
} from "./store.js";
import type {
  AccountRecord,
  GuardrailBreach,
  GuardrailBreachPolicy,
  GuardrailCurrentSpend,
  GuardrailEvaluationResult,
  GuardrailProtectedPool,
  GuardrailsConfig,
  ProviderKind,
  SpilloverLedgerEntry,
  TrafficClass,
} from "./types.js";
import { withVaultLock } from "./vaultLock.js";

export const MAX_RESERVE_FLOOR_PCT = 95;
export const MAX_DAILY_BUDGET_USD = 100_000;
export const MAX_MONTHLY_BUDGET_USD = 1_000_000;
export const MAX_POOL_RESERVE_FLOOR_ENTRIES = 128;
const MAX_ENTRY_USD_BOUND = 10_000_000;

export const VALID_TRAFFIC_CLASSES: ReadonlySet<TrafficClass> = new Set<TrafficClass>([
  "interactive",
  "background",
  "swarm",
  "arena",
]);

export const VALID_GUARDRAIL_POLICIES: ReadonlySet<GuardrailBreachPolicy> =
  new Set<GuardrailBreachPolicy>(["warn", "downgrade_local", "block_non_free"]);

const VALID_PROVIDERS: ReadonlySet<ProviderKind> = new Set<ProviderKind>([
  "openai",
  "anthropic",
  "google",
  "antigravity",
  "openrouter",
  "local",
  "custom",
]);

const VALID_UPDATE_MODES = new Set<"merge" | "replace" | "reset">(["merge", "replace", "reset"]);

const ALLOWED_CONFIG_TOP_KEYS = new Set([
  "schemaVersion",
  "enabled",
  "defaultReserveFloorPct",
  "providerReserveFloors",
  "poolReserveFloors",
  "softDailyUsd",
  "hardDailyUsd",
  "softMonthlyUsd",
  "hardMonthlyUsd",
  "onBudgetExceeded",
  "updatedAt",
]);

const ALLOWED_UPDATE_TOP_KEYS = new Set([
  "mode",
  "enabled",
  "defaultReserveFloorPct",
  "providerReserveFloors",
  "poolReserveFloors",
  "softDailyUsd",
  "hardDailyUsd",
  "softMonthlyUsd",
  "hardMonthlyUsd",
  "onBudgetExceeded",
  "nowMs",
]);

const FORBIDDEN_PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const SAFE_SEGMENT_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/;
const SAFE_POOL_SUFFIX_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,47}$/;
const SECRET_PREFIX_REGEX =
  /^(?:sk-[A-Za-z0-9._-]{6,}|(?:sk|rk)_(?:live|test)_[A-Za-z0-9_-]{6,}|gh[pousr]_[A-Za-z0-9_]{6,}|github_pat_[A-Za-z0-9_]{6,}|AIza[0-9A-Za-z_-]{8,}|(?:AKIA|ASIA)[0-9A-Z]{12,}|xox[baprs]-[A-Za-z0-9-]{6,}|glpat-[A-Za-z0-9_-]{6,}|ya29\.[A-Za-z0-9_-]{8,}|xai-[A-Za-z0-9]{10,}|(?:gsk|hf)_[A-Za-z0-9]{10,}|eyJ[A-Za-z0-9_-]{10,}\.|hr_[A-Za-z0-9_-]{8,})/i;

export class GuardrailsValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GuardrailsValidationError";
  }
}

export interface GuardrailsUpdateInput {
  mode?: "merge" | "replace" | "reset";
  enabled?: boolean;
  defaultReserveFloorPct?: number | null;
  providerReserveFloors?: Partial<Record<ProviderKind, number | null>>;
  poolReserveFloors?: Record<string, number | null>;
  softDailyUsd?: number | null;
  hardDailyUsd?: number | null;
  softMonthlyUsd?: number | null;
  hardMonthlyUsd?: number | null;
  onBudgetExceeded?: GuardrailBreachPolicy;
  nowMs?: number;
}

export const DEFAULT_GUARDRAILS_CONFIG: Readonly<GuardrailsConfig> = Object.freeze({
  schemaVersion: 1,
  enabled: false,
  onBudgetExceeded: "warn",
});

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, value));
}

function round2(value: number): number {
  if (!Number.isFinite(value)) return 0;
  const rounded = Math.round(value * 100) / 100;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function round4(value: number): number {
  if (!Number.isFinite(value)) return 0;
  const rounded = Math.round(value * 10_000) / 10_000;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function defineOwnProp<T>(target: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function assertNotForbiddenProtoKey(key: string, fieldPath: string): void {
  if (FORBIDDEN_PROTO_KEYS.has(key) || FORBIDDEN_PROTO_KEYS.has(key.trim().toLowerCase())) {
    throw new GuardrailsValidationError(`Forbidden prototype key '${key}' in ${fieldPath}.`);
  }
}

function validateReserveFloorValue(raw: unknown, fieldPath: string): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    throw new GuardrailsValidationError(
      `Invalid reserve floor at '${fieldPath}': expected a finite number between 0 and ${MAX_RESERVE_FLOOR_PCT}.`,
    );
  }
  if (raw < 0 || raw > MAX_RESERVE_FLOOR_PCT) {
    throw new GuardrailsValidationError(
      `Reserve floor at '${fieldPath}' (${raw}) must be between 0 and ${MAX_RESERVE_FLOOR_PCT}%.`,
    );
  }
  return round2(raw);
}

function validateBudgetCapValue(raw: unknown, fieldPath: string, maxUsd: number): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    throw new GuardrailsValidationError(
      `Invalid budget cap at '${fieldPath}': expected a finite number between 0 and ${maxUsd}.`,
    );
  }
  if (raw < 0 || raw > maxUsd) {
    throw new GuardrailsValidationError(
      `Budget cap at '${fieldPath}' (${raw}) must be between 0 and ${maxUsd} USD.`,
    );
  }
  return round4(raw);
}

function validateProviderKey(raw: string, fieldPath: string): ProviderKind {
  assertNotForbiddenProtoKey(raw, fieldPath);
  if (typeof raw !== "string" || !raw || raw !== raw.trim()) {
    throw new GuardrailsValidationError(`Invalid provider '${String(raw)}' in ${fieldPath}.`);
  }
  if (!VALID_PROVIDERS.has(raw as ProviderKind)) {
    throw new GuardrailsValidationError(
      `Invalid provider '${raw}' in ${fieldPath}. Expected one of: ${[...VALID_PROVIDERS].join(", ")}.`,
    );
  }
  return raw as ProviderKind;
}

export function validatePoolReserveFloorKey(raw: string, fieldPath = "poolReserveFloors"): string {
  assertNotForbiddenProtoKey(raw, fieldPath);
  if (typeof raw !== "string" || !raw || raw !== raw.trim()) {
    throw new GuardrailsValidationError(
      `Invalid pool reserve floor key '${String(raw)}' in ${fieldPath}: must be a trimmed non-empty slug.`,
    );
  }
  if (raw === "." || raw === ".." || raw.includes("..")) {
    throw new GuardrailsValidationError(
      `Invalid pool reserve floor key '${raw}' in ${fieldPath}: path traversal segments are not allowed.`,
    );
  }
  if (raw.includes("@") || raw.includes("/") || raw.includes("\\")) {
    throw new GuardrailsValidationError(
      `Invalid pool reserve floor key '${raw}' in ${fieldPath}: emails and filesystem paths are not allowed.`,
    );
  }
  if (SECRET_PREFIX_REGEX.test(raw) || redactPotentialSecrets(raw) !== raw) {
    throw new GuardrailsValidationError(
      `Invalid pool reserve floor key in ${fieldPath}: secret-like tokens are not allowed.`,
    );
  }

  const colonIdx = raw.indexOf(":");
  if (colonIdx < 0) {
    if (!SAFE_SEGMENT_REGEX.test(raw)) {
      throw new GuardrailsValidationError(
        `Invalid pool reserve floor key '${raw}' in ${fieldPath}: must match safe account/pool slug format.`,
      );
    }
    return raw;
  }

  if (raw.indexOf(":", colonIdx + 1) >= 0) {
    throw new GuardrailsValidationError(
      `Invalid pool reserve floor key '${raw}' in ${fieldPath}: expected 'accountId', 'accountId:poolId', or 'provider:poolId'.`,
    );
  }

  const left = raw.slice(0, colonIdx);
  const right = raw.slice(colonIdx + 1);
  assertNotForbiddenProtoKey(left, fieldPath);
  assertNotForbiddenProtoKey(right, fieldPath);
  if (
    !SAFE_SEGMENT_REGEX.test(left) ||
    !SAFE_POOL_SUFFIX_REGEX.test(right) ||
    SECRET_PREFIX_REGEX.test(left) ||
    SECRET_PREFIX_REGEX.test(right)
  ) {
    throw new GuardrailsValidationError(
      `Invalid pool reserve floor key '${raw}' in ${fieldPath}: segments must be safe non-secret slugs.`,
    );
  }
  return `${left}:${right}`;
}

function validateProviderFloorMap(
  raw: unknown,
  allowNullClears: boolean,
): Partial<Record<ProviderKind, number | null>> {
  if (!isPlainObject(raw)) {
    throw new GuardrailsValidationError("Field 'providerReserveFloors' must be a plain object.");
  }
  const result: Partial<Record<ProviderKind, number | null>> = {};
  for (const key of Object.getOwnPropertyNames(raw)) {
    const fieldPath = `providerReserveFloors.${key}`;
    const provider = validateProviderKey(key, fieldPath);
    const val = raw[key];
    if (val === null) {
      if (!allowNullClears) {
        throw new GuardrailsValidationError(
          `Null value at '${fieldPath}' is only allowed when clearing entries.`,
        );
      }
      defineOwnProp(result as Record<string, number | null>, provider, null);
    } else {
      defineOwnProp(
        result as Record<string, number | null>,
        provider,
        validateReserveFloorValue(val, fieldPath),
      );
    }
  }
  return result;
}

function validatePoolFloorMap(
  raw: unknown,
  allowNullClears: boolean,
): Record<string, number | null> {
  if (!isPlainObject(raw)) {
    throw new GuardrailsValidationError("Field 'poolReserveFloors' must be a plain object.");
  }
  const keys = Object.getOwnPropertyNames(raw);
  if (keys.length > MAX_POOL_RESERVE_FLOOR_ENTRIES) {
    throw new GuardrailsValidationError(
      `Field 'poolReserveFloors' exceeds maximum of ${MAX_POOL_RESERVE_FLOOR_ENTRIES} entries.`,
    );
  }
  const result: Record<string, number | null> = {};
  for (const key of keys) {
    const fieldPath = `poolReserveFloors.${key}`;
    const validKey = validatePoolReserveFloorKey(key, fieldPath);
    const val = raw[key];
    if (val === null) {
      if (!allowNullClears) {
        throw new GuardrailsValidationError(
          `Null value at '${fieldPath}' is only allowed when clearing entries.`,
        );
      }
      defineOwnProp(result, validKey, null);
    } else {
      defineOwnProp(result, validKey, validateReserveFloorValue(val, fieldPath));
    }
  }
  return result;
}

function stripNullEntries<T extends Record<string, number | null>>(map: T): Record<string, number> {
  const clean: Record<string, number> = {};
  for (const key of Object.getOwnPropertyNames(map)) {
    const val = map[key];
    if (typeof val === "number" && Number.isFinite(val)) {
      defineOwnProp(clean, key, val);
    }
  }
  return clean;
}

function enforceBudgetCapOrdering(cfg: {
  softDailyUsd?: number | null;
  hardDailyUsd?: number | null;
  softMonthlyUsd?: number | null;
  hardMonthlyUsd?: number | null;
}): void {
  if (
    typeof cfg.softDailyUsd === "number" &&
    typeof cfg.hardDailyUsd === "number" &&
    cfg.softDailyUsd > cfg.hardDailyUsd
  ) {
    throw new GuardrailsValidationError(
      `softDailyUsd (${cfg.softDailyUsd}) cannot exceed hardDailyUsd (${cfg.hardDailyUsd}).`,
    );
  }
  if (
    typeof cfg.softMonthlyUsd === "number" &&
    typeof cfg.hardMonthlyUsd === "number" &&
    cfg.softMonthlyUsd > cfg.hardMonthlyUsd
  ) {
    throw new GuardrailsValidationError(
      `softMonthlyUsd (${cfg.softMonthlyUsd}) cannot exceed hardMonthlyUsd (${cfg.hardMonthlyUsd}).`,
    );
  }
}

/**
 * Strictly validates a GuardrailsConfig object.
 * Rejects non-plain objects, unknown top-level keys, prototype pollution keys,
 * emails/paths/secrets in pool keys, >128 pool keys, out-of-range floors/caps,
 * and inverted soft/hard budget thresholds.
 */
export function validateGuardrailsConfig(
  raw: unknown,
  opts?: { allowNullClears?: boolean },
): GuardrailsConfig {
  if (!isPlainObject(raw)) {
    throw new GuardrailsValidationError("Guardrails configuration must be a plain JSON object.");
  }

  const allowNullClears = opts?.allowNullClears === true;
  for (const key of Object.getOwnPropertyNames(raw)) {
    assertNotForbiddenProtoKey(key, "guardrails");
    if (!ALLOWED_CONFIG_TOP_KEYS.has(key)) {
      throw new GuardrailsValidationError(
        `Unknown field '${key}' in guardrails config. Allowed fields: ${[...ALLOWED_CONFIG_TOP_KEYS].join(", ")}.`,
      );
    }
  }

  if (raw.schemaVersion !== undefined && raw.schemaVersion !== 1) {
    throw new GuardrailsValidationError(
      `Invalid 'schemaVersion': expected 1, got ${String(raw.schemaVersion)}.`,
    );
  }

  let enabled = false;
  if (raw.enabled !== undefined) {
    if (typeof raw.enabled !== "boolean") {
      throw new GuardrailsValidationError("Field 'enabled' must be a boolean.");
    }
    enabled = raw.enabled;
  }

  let onBudgetExceeded: GuardrailBreachPolicy = "warn";
  if (raw.onBudgetExceeded !== undefined) {
    if (
      typeof raw.onBudgetExceeded !== "string" ||
      !VALID_GUARDRAIL_POLICIES.has(raw.onBudgetExceeded as GuardrailBreachPolicy)
    ) {
      throw new GuardrailsValidationError(
        `Invalid 'onBudgetExceeded' '${String(raw.onBudgetExceeded)}'. Expected one of: ${[...VALID_GUARDRAIL_POLICIES].join(", ")}.`,
      );
    }
    onBudgetExceeded = raw.onBudgetExceeded as GuardrailBreachPolicy;
  }

  let defaultReserveFloorPct: number | undefined;
  if (raw.defaultReserveFloorPct !== undefined) {
    if (raw.defaultReserveFloorPct === null) {
      if (!allowNullClears) {
        throw new GuardrailsValidationError(
          "Field 'defaultReserveFloorPct' cannot be null outside merge/clear updates.",
        );
      }
    } else {
      defaultReserveFloorPct = validateReserveFloorValue(
        raw.defaultReserveFloorPct,
        "defaultReserveFloorPct",
      );
    }
  }

  let providerReserveFloors: Partial<Record<ProviderKind, number>> | undefined;
  if (raw.providerReserveFloors !== undefined) {
    const parsed = validateProviderFloorMap(raw.providerReserveFloors, allowNullClears);
    const cleaned = stripNullEntries(parsed as Record<string, number | null>) as Partial<
      Record<ProviderKind, number>
    >;
    if (Object.keys(cleaned).length > 0) {
      providerReserveFloors = cleaned;
    }
  }

  let poolReserveFloors: Record<string, number> | undefined;
  if (raw.poolReserveFloors !== undefined) {
    const parsed = validatePoolFloorMap(raw.poolReserveFloors, allowNullClears);
    const cleaned = stripNullEntries(parsed);
    if (Object.keys(cleaned).length > 0) {
      poolReserveFloors = cleaned;
    }
  }

  const parseCap = (val: unknown, name: string, maxUsd: number): number | undefined => {
    if (val === undefined) return undefined;
    if (val === null) {
      if (!allowNullClears) {
        throw new GuardrailsValidationError(
          `Field '${name}' cannot be null outside merge/clear updates.`,
        );
      }
      return undefined;
    }
    return validateBudgetCapValue(val, name, maxUsd);
  };

  const softDailyUsd = parseCap(raw.softDailyUsd, "softDailyUsd", MAX_DAILY_BUDGET_USD);
  const hardDailyUsd = parseCap(raw.hardDailyUsd, "hardDailyUsd", MAX_DAILY_BUDGET_USD);
  const softMonthlyUsd = parseCap(raw.softMonthlyUsd, "softMonthlyUsd", MAX_MONTHLY_BUDGET_USD);
  const hardMonthlyUsd = parseCap(raw.hardMonthlyUsd, "hardMonthlyUsd", MAX_MONTHLY_BUDGET_USD);

  enforceBudgetCapOrdering({
    softDailyUsd,
    hardDailyUsd,
    softMonthlyUsd,
    hardMonthlyUsd,
  });

  let updatedAt: string | undefined;
  if (raw.updatedAt !== undefined) {
    if (typeof raw.updatedAt !== "string" || !Number.isFinite(Date.parse(raw.updatedAt))) {
      throw new GuardrailsValidationError("Field 'updatedAt' must be a valid ISO-8601 timestamp.");
    }
    updatedAt = new Date(Date.parse(raw.updatedAt)).toISOString();
  }

  return {
    schemaVersion: 1,
    enabled,
    ...(defaultReserveFloorPct !== undefined ? { defaultReserveFloorPct } : {}),
    ...(providerReserveFloors !== undefined ? { providerReserveFloors } : {}),
    ...(poolReserveFloors !== undefined ? { poolReserveFloors } : {}),
    ...(softDailyUsd !== undefined ? { softDailyUsd } : {}),
    ...(hardDailyUsd !== undefined ? { hardDailyUsd } : {}),
    ...(softMonthlyUsd !== undefined ? { softMonthlyUsd } : {}),
    ...(hardMonthlyUsd !== undefined ? { hardMonthlyUsd } : {}),
    onBudgetExceeded,
    ...(updatedAt !== undefined ? { updatedAt } : {}),
  };
}

/**
 * Loads persisted guardrails configuration from `$HEADRACE_HOME/guardrails.json`.
 * Refuses symlinks and non-regular files; recovers cleanly to defaults on absent or corrupt JSON.
 */
export function loadGuardrailsConfig(store: HeadraceStore): GuardrailsConfig {
  assertNotSymlink(store.homeDir);
  assertNotSymlink(store.guardrailsPath);
  let raw: unknown;
  try {
    raw = readJsonIfExists<unknown>(store.guardrailsPath, null);
  } catch (err) {
    if (err instanceof SyntaxError) {
      return { ...DEFAULT_GUARDRAILS_CONFIG };
    }
    throw err;
  }
  if (raw === null) {
    return { ...DEFAULT_GUARDRAILS_CONFIG };
  }
  try {
    return validateGuardrailsConfig(raw);
  } catch {
    return { ...DEFAULT_GUARDRAILS_CONFIG };
  }
}

interface ParsedGuardrailsUpdate {
  mode: "merge" | "replace" | "reset";
  nowMs: number;
  nowIso: string;
  enabled?: boolean;
  onBudgetExceeded?: GuardrailBreachPolicy;
  parsedDefaultFloor: number | null | undefined;
  parsedProviderFloors: Partial<Record<ProviderKind, number | null>> | undefined;
  parsedPoolFloors: Record<string, number | null> | undefined;
  parsedSoftDaily: number | null | undefined;
  parsedHardDaily: number | null | undefined;
  parsedSoftMonthly: number | null | undefined;
  parsedHardMonthly: number | null | undefined;
}

function parseGuardrailsUpdateInput(update: GuardrailsUpdateInput): ParsedGuardrailsUpdate {
  if (!isPlainObject(update)) {
    throw new GuardrailsValidationError("Guardrails update payload must be a plain JSON object.");
  }

  for (const key of Object.getOwnPropertyNames(update)) {
    assertNotForbiddenProtoKey(key, "guardrails update");
    if (!ALLOWED_UPDATE_TOP_KEYS.has(key)) {
      throw new GuardrailsValidationError(
        `Unknown field '${key}' in guardrails update. Allowed fields: ${[...ALLOWED_UPDATE_TOP_KEYS].join(", ")}.`,
      );
    }
  }

  const mode = update.mode === undefined ? "merge" : update.mode;
  if (typeof mode !== "string" || !VALID_UPDATE_MODES.has(mode as "merge" | "replace" | "reset")) {
    throw new GuardrailsValidationError(
      `Invalid mode '${String(update.mode)}'. Expected one of: merge, replace, reset.`,
    );
  }

  if (
    update.nowMs !== undefined &&
    (typeof update.nowMs !== "number" || !Number.isFinite(update.nowMs))
  ) {
    throw new GuardrailsValidationError("Field 'nowMs' must be a finite number.");
  }
  const nowMs = update.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();

  // Validate supplied fields up front before touching disk or acquiring a lock.
  if (update.enabled !== undefined && typeof update.enabled !== "boolean") {
    throw new GuardrailsValidationError("Field 'enabled' must be a boolean.");
  }
  if (
    update.onBudgetExceeded !== undefined &&
    (typeof update.onBudgetExceeded !== "string" ||
      !VALID_GUARDRAIL_POLICIES.has(update.onBudgetExceeded as GuardrailBreachPolicy))
  ) {
    throw new GuardrailsValidationError(
      `Invalid 'onBudgetExceeded' '${String(update.onBudgetExceeded)}'. Expected one of: ${[...VALID_GUARDRAIL_POLICIES].join(", ")}.`,
    );
  }

  const allowNullClears = mode === "merge" || mode === "reset";

  let parsedDefaultFloor: number | null | undefined;
  if (update.defaultReserveFloorPct !== undefined) {
    if (update.defaultReserveFloorPct === null) {
      if (!allowNullClears) {
        throw new GuardrailsValidationError(
          "Field 'defaultReserveFloorPct' cannot be null in replace mode.",
        );
      }
      parsedDefaultFloor = null;
    } else {
      parsedDefaultFloor = validateReserveFloorValue(
        update.defaultReserveFloorPct,
        "defaultReserveFloorPct",
      );
    }
  }

  const parsedProviderFloors =
    update.providerReserveFloors !== undefined
      ? validateProviderFloorMap(update.providerReserveFloors, allowNullClears)
      : undefined;
  const parsedPoolFloors =
    update.poolReserveFloors !== undefined
      ? validatePoolFloorMap(update.poolReserveFloors, allowNullClears)
      : undefined;

  const parseUpdateCap = (
    val: unknown,
    fieldName: string,
    maxUsd: number,
  ): number | null | undefined => {
    if (val === undefined) return undefined;
    if (val === null) {
      if (!allowNullClears) {
        throw new GuardrailsValidationError(`Field '${fieldName}' cannot be null in replace mode.`);
      }
      return null;
    }
    return validateBudgetCapValue(val, fieldName, maxUsd);
  };

  const parsedSoftDaily = parseUpdateCap(update.softDailyUsd, "softDailyUsd", MAX_DAILY_BUDGET_USD);
  const parsedHardDaily = parseUpdateCap(update.hardDailyUsd, "hardDailyUsd", MAX_DAILY_BUDGET_USD);
  const parsedSoftMonthly = parseUpdateCap(
    update.softMonthlyUsd,
    "softMonthlyUsd",
    MAX_MONTHLY_BUDGET_USD,
  );
  const parsedHardMonthly = parseUpdateCap(
    update.hardMonthlyUsd,
    "hardMonthlyUsd",
    MAX_MONTHLY_BUDGET_USD,
  );

  return {
    mode: mode as "merge" | "replace" | "reset",
    nowMs,
    nowIso,
    enabled: update.enabled,
    onBudgetExceeded: update.onBudgetExceeded as GuardrailBreachPolicy | undefined,
    parsedDefaultFloor,
    parsedProviderFloors,
    parsedPoolFloors,
    parsedSoftDaily,
    parsedHardDaily,
    parsedSoftMonthly,
    parsedHardMonthly,
  };
}

function applyParsedGuardrailsUpdate(
  existing: GuardrailsConfig,
  parsed: ParsedGuardrailsUpdate,
): GuardrailsConfig {
  const {
    mode,
    nowIso,
    enabled,
    onBudgetExceeded,
    parsedDefaultFloor,
    parsedProviderFloors,
    parsedPoolFloors,
    parsedSoftDaily,
    parsedHardDaily,
    parsedSoftMonthly,
    parsedHardMonthly,
  } = parsed;

  if (mode === "reset") {
    return {
      ...DEFAULT_GUARDRAILS_CONFIG,
      updatedAt: nowIso,
    };
  }

  if (mode === "replace") {
    const candidate: Record<string, unknown> = {
      schemaVersion: 1,
      enabled: enabled ?? false,
      onBudgetExceeded: onBudgetExceeded ?? "warn",
      updatedAt: nowIso,
    };
    if (typeof parsedDefaultFloor === "number") {
      candidate.defaultReserveFloorPct = parsedDefaultFloor;
    }
    if (parsedProviderFloors) {
      candidate.providerReserveFloors = stripNullEntries(
        parsedProviderFloors as Record<string, number | null>,
      );
    }
    if (parsedPoolFloors) {
      candidate.poolReserveFloors = stripNullEntries(parsedPoolFloors);
    }
    if (typeof parsedSoftDaily === "number") candidate.softDailyUsd = parsedSoftDaily;
    if (typeof parsedHardDaily === "number") candidate.hardDailyUsd = parsedHardDaily;
    if (typeof parsedSoftMonthly === "number") candidate.softMonthlyUsd = parsedSoftMonthly;
    if (typeof parsedHardMonthly === "number") candidate.hardMonthlyUsd = parsedHardMonthly;
    return validateGuardrailsConfig(candidate);
  }

  const mergedProviderFloors: Record<string, number> = {};
  if (existing.providerReserveFloors) {
    for (const [k, v] of Object.entries(existing.providerReserveFloors)) {
      if (typeof v === "number" && Number.isFinite(v)) {
        defineOwnProp(mergedProviderFloors, k, v);
      }
    }
  }
  if (parsedProviderFloors) {
    for (const k of Object.getOwnPropertyNames(parsedProviderFloors)) {
      const val = (parsedProviderFloors as Record<string, number | null>)[k];
      if (val === null) {
        delete mergedProviderFloors[k];
      } else if (typeof val === "number") {
        defineOwnProp(mergedProviderFloors, k, val);
      }
    }
  }

  const mergedPoolFloors: Record<string, number> = {};
  if (existing.poolReserveFloors) {
    for (const [k, v] of Object.entries(existing.poolReserveFloors)) {
      if (typeof v === "number" && Number.isFinite(v)) {
        defineOwnProp(mergedPoolFloors, k, v);
      }
    }
  }
  if (parsedPoolFloors) {
    for (const k of Object.getOwnPropertyNames(parsedPoolFloors)) {
      const val = parsedPoolFloors[k];
      if (val === null) {
        delete mergedPoolFloors[k];
      } else if (typeof val === "number") {
        defineOwnProp(mergedPoolFloors, k, val);
      }
    }
  }

  if (Object.keys(mergedPoolFloors).length > MAX_POOL_RESERVE_FLOOR_ENTRIES) {
    throw new GuardrailsValidationError(
      `Merged 'poolReserveFloors' (${Object.keys(mergedPoolFloors).length}) exceeds maximum of ${MAX_POOL_RESERVE_FLOOR_ENTRIES} entries.`,
    );
  }

  const resolveScalar = <T>(
    incoming: T | null | undefined,
    current: T | null | undefined,
  ): T | undefined => {
    if (incoming === null) return undefined;
    if (incoming !== undefined) return incoming;
    if (current === null || current === undefined) return undefined;
    return current;
  };

  const mergedDefaultFloor = resolveScalar(parsedDefaultFloor, existing.defaultReserveFloorPct);
  const mergedSoftDaily = resolveScalar(parsedSoftDaily, existing.softDailyUsd);
  const mergedHardDaily = resolveScalar(parsedHardDaily, existing.hardDailyUsd);
  const mergedSoftMonthly = resolveScalar(parsedSoftMonthly, existing.softMonthlyUsd);
  const mergedHardMonthly = resolveScalar(parsedHardMonthly, existing.hardMonthlyUsd);

  const candidate: Record<string, unknown> = {
    schemaVersion: 1,
    enabled: enabled ?? existing.enabled,
    onBudgetExceeded: onBudgetExceeded ?? existing.onBudgetExceeded,
    updatedAt: nowIso,
  };
  if (mergedDefaultFloor !== undefined) candidate.defaultReserveFloorPct = mergedDefaultFloor;
  if (Object.keys(mergedProviderFloors).length > 0) {
    candidate.providerReserveFloors = mergedProviderFloors;
  }
  if (Object.keys(mergedPoolFloors).length > 0) {
    candidate.poolReserveFloors = mergedPoolFloors;
  }
  if (mergedSoftDaily !== undefined) candidate.softDailyUsd = mergedSoftDaily;
  if (mergedHardDaily !== undefined) candidate.hardDailyUsd = mergedHardDaily;
  if (mergedSoftMonthly !== undefined) candidate.softMonthlyUsd = mergedSoftMonthly;
  if (mergedHardMonthly !== undefined) candidate.hardMonthlyUsd = mergedHardMonthly;

  return validateGuardrailsConfig(candidate);
}

/**
 * Atomically persists guardrails configuration to `$HEADRACE_HOME/guardrails.json`
 * (`0600`) under `withVaultLock(store.locksDir, "guardrails", ...)`.
 * Verifies symlink safety on `homeDir` and `guardrailsPath` and calls `store.initDirs()`
 * BEFORE acquiring any lock.
 */
export async function saveGuardrailsConfig(
  store: HeadraceStore,
  update: GuardrailsUpdateInput,
): Promise<GuardrailsConfig> {
  const parsed = parseGuardrailsUpdateInput(update);

  // Symlink & directory hygiene BEFORE acquiring any vault lock.
  assertNotSymlink(store.homeDir);
  assertNotSymlink(store.guardrailsPath);
  store.initDirs();

  return withVaultLock(store.locksDir, "guardrails", async () => {
    assertNotSymlink(store.homeDir);
    assertNotSymlink(store.guardrailsPath);

    try {
      const existingStat = fs.lstatSync(store.guardrailsPath);
      if (!existingStat.isFile()) {
        throw new Error(
          `Refusing to overwrite non-regular guardrails file: ${store.guardrailsPath}`,
        );
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        throw err;
      }
    }

    const existing =
      parsed.mode === "merge" ? loadGuardrailsConfig(store) : DEFAULT_GUARDRAILS_CONFIG;
    const nextConfig = applyParsedGuardrailsUpdate(existing, parsed);
    writeJsonAtomic(store.guardrailsPath, nextConfig);
    return nextConfig;
  });
}

/**
 * Atomically reads, computes a guarded update against live on-disk state, validates,
 * and writes `$HEADRACE_HOME/guardrails.json` inside a single `"guardrails"` vault lock.
 * Eliminates cross-process TOCTOU races for monotonic playbook tightening.
 */
export async function mutateGuardrailsConfigAtomic<T>(
  store: HeadraceStore,
  compute: (currentOnDisk: GuardrailsConfig) => {
    update: GuardrailsUpdateInput;
    result: T;
  },
  opts?: { nowMs?: number },
): Promise<{ config: GuardrailsConfig; result: T }> {
  if (
    opts?.nowMs !== undefined &&
    (typeof opts.nowMs !== "number" || !Number.isFinite(opts.nowMs))
  ) {
    throw new GuardrailsValidationError("Field 'nowMs' must be a finite number.");
  }
  const defaultNowMs = opts?.nowMs;

  // Symlink & directory hygiene BEFORE acquiring any vault lock.
  assertNotSymlink(store.homeDir);
  assertNotSymlink(store.guardrailsPath);
  store.initDirs();

  return withVaultLock(store.locksDir, "guardrails", async () => {
    assertNotSymlink(store.homeDir);
    assertNotSymlink(store.guardrailsPath);

    try {
      const existingStat = fs.lstatSync(store.guardrailsPath);
      if (!existingStat.isFile()) {
        throw new Error(
          `Refusing to overwrite non-regular guardrails file: ${store.guardrailsPath}`,
        );
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        throw err;
      }
    }

    const existing = loadGuardrailsConfig(store);
    const { update, result } = compute(existing);
    const parsed = parseGuardrailsUpdateInput({
      ...update,
      ...(update.nowMs === undefined && defaultNowMs !== undefined ? { nowMs: defaultNowMs } : {}),
    });
    const nextConfig = applyParsedGuardrailsUpdate(existing, parsed);
    writeJsonAtomic(store.guardrailsPath, nextConfig);
    return { config: nextConfig, result };
  });
}

/**
 * Atomically resets `$HEADRACE_HOME/guardrails.json` back to defaults.
 */
export async function resetGuardrailsConfig(
  store: HeadraceStore,
  nowMs?: number,
): Promise<GuardrailsConfig> {
  return saveGuardrailsConfig(store, {
    mode: "reset",
    ...(nowMs !== undefined ? { nowMs } : {}),
  });
}

function extractLedgerEntryUsd(entry: SpilloverLedgerEntry): number {
  if (!entry || typeof entry !== "object") return 0;
  // Free local inference (e.g. Ollama) must never count as USD spend or trip budget caps.
  if (entry.billingKind === "local_free") return 0;
  const rec = entry as unknown as Record<string, unknown>;
  const avoided =
    typeof entry.estimatedAvoidedPaygUsd === "number" &&
    Number.isFinite(entry.estimatedAvoidedPaygUsd) &&
    entry.estimatedAvoidedPaygUsd > 0
      ? Math.min(entry.estimatedAvoidedPaygUsd, MAX_ENTRY_USD_BOUND)
      : 0;

  let explicitCost = 0;
  for (const field of [rec.estimatedCostUsd, rec.actualCostUsd, rec.paygCostUsd, rec.costUsd]) {
    if (typeof field === "number" && Number.isFinite(field) && field > 0) {
      explicitCost = Math.min(field, MAX_ENTRY_USD_BOUND);
      break;
    }
  }

  if (explicitCost > 0) {
    return explicitCost;
  }
  if (avoided > 0) {
    return avoided;
  }

  // PAYG entries intentionally store estimatedAvoidedPaygUsd = 0 in buildSpilloverLedgerEntry;
  // estimate their actual USD cost from totalTokens & catalog blended rate when no explicit cost field exists.
  if (
    entry.billingKind === "api_payg" &&
    typeof entry.totalTokens === "number" &&
    Number.isFinite(entry.totalTokens) &&
    entry.totalTokens > 0 &&
    typeof entry.modelId === "string" &&
    entry.modelId.trim().length > 0
  ) {
    const spec = lookupModelSpec(entry.modelId);
    if (Number.isFinite(spec.paygBlendedCostPer1M) && spec.paygBlendedCostPer1M > 0) {
      return Math.min(
        (entry.totalTokens / 1_000_000) * spec.paygBlendedCostPer1M,
        MAX_ENTRY_USD_BOUND,
      );
    }
  }

  return 0;
}

/**
 * Streams `store.iterateLedgerEntries()` in constant memory and sums UTC calendar-day
 * and UTC calendar-month USD-equivalent spend, safely rounded to 4 decimals with zero PII.
 */
export function computeCurrentSpendFromStore(
  store: HeadraceStore,
  nowMs = Date.now(),
): { dailyUsd: number; monthlyUsd: number } {
  const safeNow = Number.isFinite(nowMs) ? nowMs : Date.now();
  const nowDate = new Date(safeNow);
  const utcYear = nowDate.getUTCFullYear();
  const utcMonth = nowDate.getUTCMonth();
  const utcDay = nowDate.getUTCDate();

  const monthStartMs = Date.UTC(utcYear, utcMonth, 1, 0, 0, 0, 0);
  const monthEndMs = Date.UTC(utcYear, utcMonth + 1, 1, 0, 0, 0, 0);
  const dayStartMs = Date.UTC(utcYear, utcMonth, utcDay, 0, 0, 0, 0);
  const dayEndMs = Date.UTC(utcYear, utcMonth, utcDay + 1, 0, 0, 0, 0);

  let dailySum = 0;
  let monthlySum = 0;

  for (const entry of store.iterateLedgerEntries()) {
    if (!entry || typeof entry.timestamp !== "string") continue;
    const tsMs = Date.parse(entry.timestamp);
    if (!Number.isFinite(tsMs)) continue;
    if (tsMs < monthStartMs || tsMs >= monthEndMs) continue;

    const usd = extractLedgerEntryUsd(entry);
    if (usd <= 0) continue;
    monthlySum += usd;
    if (tsMs >= dayStartMs && tsMs < dayEndMs) {
      dailySum += usd;
    }
  }

  return {
    dailyUsd: round4(dailySum),
    monthlyUsd: round4(monthlySum),
  };
}

function lookupOwnFloor(
  map: Record<string, number> | Partial<Record<ProviderKind, number>> | undefined,
  key: string,
): number | undefined {
  if (!map || !key || FORBIDDEN_PROTO_KEYS.has(key)) return undefined;
  if (!Object.hasOwn(map, key)) return undefined;
  const val = (map as Record<string, unknown>)[key];
  if (typeof val === "number" && Number.isFinite(val) && val >= 0 && val <= MAX_RESERVE_FLOOR_PCT) {
    return round2(val);
  }
  return undefined;
}

/**
 * Resolves the effective interactive reserve floor percentage for an `(account, poolId)` pair.
 * Precedence:
 *   1. `poolReserveFloors["${account.id}:${poolId}"]`
 *   2. `poolReserveFloors[account.id]`
 *   3. `poolReserveFloors["${account.provider}:${poolId}"]`
 *   4. `providerReserveFloors[account.provider]`
 *   5. `defaultReserveFloorPct`
 * Returns `null` for `local_free` accounts or when no reserve floor is configured.
 */
export function resolveAccountReserveFloor(
  config: GuardrailsConfig,
  account: AccountRecord,
  poolId?: string,
): { floorPct: number; source: "pool" | "provider" | "default" } | null {
  if (account.billingKind === "local_free") {
    return null;
  }

  const safePool = normalizePoolId(poolId);

  if (safePool) {
    const exactPool = lookupOwnFloor(config.poolReserveFloors, `${account.id}:${safePool}`);
    if (exactPool !== undefined) {
      return { floorPct: exactPool, source: "pool" };
    }
  }

  const accountFloor = lookupOwnFloor(config.poolReserveFloors, account.id);
  if (accountFloor !== undefined) {
    return { floorPct: accountFloor, source: "pool" };
  }

  if (safePool) {
    const providerPoolFloor = lookupOwnFloor(
      config.poolReserveFloors,
      `${account.provider}:${safePool}`,
    );
    if (providerPoolFloor !== undefined) {
      return { floorPct: providerPoolFloor, source: "pool" };
    }
  }

  const providerFloor = lookupOwnFloor(config.providerReserveFloors, account.provider);
  if (providerFloor !== undefined) {
    return { floorPct: providerFloor, source: "provider" };
  }

  if (
    typeof config.defaultReserveFloorPct === "number" &&
    Number.isFinite(config.defaultReserveFloorPct) &&
    config.defaultReserveFloorPct >= 0 &&
    config.defaultReserveFloorPct <= MAX_RESERVE_FLOOR_PCT
  ) {
    return { floorPct: round2(config.defaultReserveFloorPct), source: "default" };
  }

  return null;
}

/**
 * Computes the tightest active quota window remaining fraction in `[0, 1]` for an
 * `(account, poolId)` pair (matching router rollover and reservation semantics).
 * Returns `null` when the account/pool has no active quota windows.
 */
export function computePoolTightestRemainingFraction(
  account: AccountRecord,
  poolId: string | undefined,
  nowMs: number,
  quotaReservations?: QuotaReservationBook,
  strictUnscoped = false,
): number | null {
  const scopedWindows = filterWindowsForPool(account.quota.windows, poolId, strictUnscoped);
  if (scopedWindows.length === 0) return null;

  const normalizedPool = normalizePoolId(poolId);
  let minRemaining = 1;
  for (const w of scopedWindows) {
    const resetMs = Date.parse(w.resetsAt);
    const rolledOver = Number.isFinite(resetMs) && resetMs <= nowMs;
    const baseRemaining = rolledOver
      ? 1
      : Number.isFinite(w.remainingFraction)
        ? clamp(w.remainingFraction, 0, 1)
        : 0;
    const effectivePool = normalizePoolId(w.poolId) ?? normalizedPool;
    const reserved = quotaReservations
      ? quotaReservations.getReservedFraction(
          account.id,
          w.kind,
          nowMs,
          rolledOver ? resetMs : undefined,
          effectivePool,
        )
      : 0;
    const remaining = round4(clamp(baseRemaining - reserved, 0, 1));
    if (remaining < minRemaining) {
      minRemaining = remaining;
    }
  }
  return minRemaining;
}

function collectEvaluationPools(
  account: AccountRecord,
): Array<{ poolId?: string; strictUnscoped: boolean }> {
  if (!hasPoolScopedQuota(account)) {
    return [{ poolId: undefined, strictUnscoped: false }];
  }

  const poolIds = new Set<string>();
  if (account.quotaPools && typeof account.quotaPools === "object") {
    for (const k of Object.keys(account.quotaPools)) {
      const safe = normalizePoolId(k);
      if (safe) poolIds.add(safe);
    }
  }
  for (const w of account.quota.windows) {
    const safe = normalizePoolId(w.poolId);
    if (safe) poolIds.add(safe);
  }
  for (const m of account.models) {
    const resolved = resolveModelQuotaPool(account, m);
    if (resolved) poolIds.add(resolved);
  }

  const out: Array<{ poolId?: string; strictUnscoped: boolean }> = [...poolIds]
    .sort((a, b) => a.localeCompare(b))
    .map((pid) => ({ poolId: pid, strictUnscoped: false }));

  const hasUnscopedWindow = account.quota.windows.some((w) => !normalizePoolId(w.poolId));
  if (hasUnscopedWindow || out.length === 0) {
    out.push({ poolId: undefined, strictUnscoped: out.length > 0 });
  }
  return out;
}

function sanitizeGuardrailAccountLabel(raw: string, fallbackId: string): string {
  const cleaned = scrubSensitiveTelemetryText(redactLocalPathsInTelemetryText(raw))
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 96);
  return cleaned || fallbackId;
}

/**
 * Pure guardrail evaluator checking soft/hard daily & monthly spend caps and
 * traffic-class-gated interactive reserve floors across the connected pool.
 * Interactive traffic (`trafficClass === "interactive"`) is ALWAYS exempt from reserve floors.
 */
export function evaluateGuardrails(params: {
  accounts: readonly AccountRecord[];
  config: GuardrailsConfig;
  trafficClass?: TrafficClass;
  currentSpend?: GuardrailCurrentSpend;
  nowMs?: number;
  quotaReservations?: QuotaReservationBook;
}): GuardrailEvaluationResult {
  const nowMs =
    typeof params.nowMs === "number" && Number.isFinite(params.nowMs) ? params.nowMs : Date.now();
  const evaluatedAt = new Date(nowMs).toISOString();
  const trafficClass: TrafficClass =
    typeof params.trafficClass === "string" &&
    VALID_TRAFFIC_CLASSES.has(params.trafficClass as TrafficClass)
      ? (params.trafficClass as TrafficClass)
      : "interactive";
  const policy: GuardrailBreachPolicy = VALID_GUARDRAIL_POLICIES.has(params.config.onBudgetExceeded)
    ? params.config.onBudgetExceeded
    : "warn";

  const dailyUsd = round4(
    typeof params.currentSpend?.dailyUsd === "number" &&
      Number.isFinite(params.currentSpend.dailyUsd) &&
      params.currentSpend.dailyUsd > 0
      ? params.currentSpend.dailyUsd
      : 0,
  );
  const monthlyUsd = round4(
    typeof params.currentSpend?.monthlyUsd === "number" &&
      Number.isFinite(params.currentSpend.monthlyUsd) &&
      params.currentSpend.monthlyUsd > 0
      ? params.currentSpend.monthlyUsd
      : 0,
  );

  if (!params.config.enabled) {
    return {
      evaluatedAt,
      enabled: false,
      trafficClass,
      policy,
      currentSpend: { dailyUsd, monthlyUsd },
      breaches: [],
      protectedPools: [],
      hardBudgetExceeded: false,
      action: "allow",
      recommendedActions: [],
    };
  }

  const breaches: GuardrailBreach[] = [];
  const cfg = params.config;

  if (typeof cfg.softDailyUsd === "number" && Number.isFinite(cfg.softDailyUsd)) {
    if (dailyUsd >= cfg.softDailyUsd) {
      breaches.push({
        kind: "soft_daily_usd",
        severity: "soft",
        currentUsd: dailyUsd,
        limitUsd: cfg.softDailyUsd,
        policy,
        message: `Daily UTC spend ($${dailyUsd.toFixed(2)}) reached soft cap ($${cfg.softDailyUsd.toFixed(2)}).`,
      });
    }
  }
  if (typeof cfg.hardDailyUsd === "number" && Number.isFinite(cfg.hardDailyUsd)) {
    if (dailyUsd >= cfg.hardDailyUsd) {
      breaches.push({
        kind: "hard_daily_usd",
        severity: "hard",
        currentUsd: dailyUsd,
        limitUsd: cfg.hardDailyUsd,
        policy,
        message: `Daily UTC spend ($${dailyUsd.toFixed(2)}) reached hard cap ($${cfg.hardDailyUsd.toFixed(2)}); policy '${policy}' active.`,
      });
    }
  }
  if (typeof cfg.softMonthlyUsd === "number" && Number.isFinite(cfg.softMonthlyUsd)) {
    if (monthlyUsd >= cfg.softMonthlyUsd) {
      breaches.push({
        kind: "soft_monthly_usd",
        severity: "soft",
        currentUsd: monthlyUsd,
        limitUsd: cfg.softMonthlyUsd,
        policy,
        message: `Monthly UTC spend ($${monthlyUsd.toFixed(2)}) reached soft cap ($${cfg.softMonthlyUsd.toFixed(2)}).`,
      });
    }
  }
  if (typeof cfg.hardMonthlyUsd === "number" && Number.isFinite(cfg.hardMonthlyUsd)) {
    if (monthlyUsd >= cfg.hardMonthlyUsd) {
      breaches.push({
        kind: "hard_monthly_usd",
        severity: "hard",
        currentUsd: monthlyUsd,
        limitUsd: cfg.hardMonthlyUsd,
        policy,
        message: `Monthly UTC spend ($${monthlyUsd.toFixed(2)}) reached hard cap ($${cfg.hardMonthlyUsd.toFixed(2)}); policy '${policy}' active.`,
      });
    }
  }

  const protectedPools: GuardrailProtectedPool[] = [];
  if (trafficClass !== "interactive") {
    for (const account of params.accounts) {
      if (account.billingKind === "local_free") continue;
      const pools = collectEvaluationPools(account);
      for (const { poolId, strictUnscoped } of pools) {
        const resolved = resolveAccountReserveFloor(cfg, account, poolId);
        if (!resolved || resolved.floorPct <= 0) continue;
        const tightest = computePoolTightestRemainingFraction(
          account,
          poolId,
          nowMs,
          params.quotaReservations,
          strictUnscoped,
        );
        if (tightest === null) continue;
        const remainingPercent = round2(tightest * 100);
        if (remainingPercent <= resolved.floorPct) {
          protectedPools.push({
            accountId: account.id,
            accountLabel: sanitizeGuardrailAccountLabel(account.label, account.id),
            provider: account.provider,
            ...(poolId ? { poolId } : {}),
            remainingPercent,
            reserveFloorPct: resolved.floorPct,
            source: resolved.source,
          });
        }
      }
    }
  }

  const hardBudgetExceeded = breaches.some((b) => b.severity === "hard");
  const action: GuardrailEvaluationResult["action"] = hardBudgetExceeded
    ? policy
    : breaches.length > 0
      ? "warn"
      : "allow";

  const recommendedActions: string[] = [];
  if (hardBudgetExceeded) {
    if (policy === "downgrade_local") {
      recommendedActions.push(
        "Hard budget cap reached: non-free pools are blocked and routing will auto-downgrade to local_free models (e.g. Ollama).",
      );
    } else if (policy === "block_non_free") {
      recommendedActions.push(
        "Hard budget cap reached: all non-free providers are blocked until the UTC budget window resets or limits are raised.",
      );
    } else {
      recommendedActions.push(
        "Hard budget cap reached under 'warn' policy: consider switching to 'conserve_cost' or enabling 'downgrade_local'.",
      );
    }
  } else if (breaches.length > 0) {
    recommendedActions.push(
      "Soft budget threshold reached: monitor spend or shift heavy background/swarm workloads to local_free or expiring surplus pools.",
    );
  }

  if (protectedPools.length > 0) {
    recommendedActions.push(
      `Holding ${protectedPools.length} pool(s) in reserve for interactive sessions while evaluating '${trafficClass}' traffic.`,
    );
  }

  return {
    evaluatedAt,
    enabled: true,
    trafficClass,
    policy,
    currentSpend: { dailyUsd, monthlyUsd },
    breaches,
    protectedPools,
    hardBudgetExceeded,
    action,
    recommendedActions,
  };
}
