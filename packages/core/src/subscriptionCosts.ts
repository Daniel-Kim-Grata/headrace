import fs from "node:fs";
import { redactPotentialSecrets } from "./hiveMemory.js";
import { redactLocalPathsInTelemetryText, scrubSensitiveTelemetryText } from "./liveTelemetry.js";
import { assertSafeAccountId, normalizePlanGroup } from "./poolOps.js";
import { type HeadraceStore, assertNotSymlink, writeJsonAtomic } from "./store.js";
import {
  DEFAULT_SUBSCRIPTION_MONTHLY_COSTS_USD,
  type SubscriptionCostOverrideConfig,
  type SubscriptionCostSource,
  loadSubscriptionCostOverrides,
  resolveSubscriptionCostsPath,
  resolveSubscriptionMonthlyCostUsd,
} from "./telemetryHistory.js";
import type { AccountBillingKind, AccountRecord, ProviderKind } from "./types.js";
import { withVaultLock } from "./vaultLock.js";

export const MAX_SUBSCRIPTION_COST_USD = 10_000;
export const MAX_COST_OVERRIDE_ENTRIES = 128;

export type SubscriptionCostScope = "account" | "planGroup" | "provider";

export interface SubscriptionCostUpdateInput {
  mode?: "replace" | "merge" | "reset";
  byAccountId?: Record<string, number | null>;
  byPlanGroup?: Record<string, number | null>;
  byProvider?: Partial<Record<ProviderKind, number | null>>;
}

export interface EffectiveAccountCostEntry {
  accountId: string;
  label: string;
  provider: ProviderKind;
  planName?: string;
  planGroup?: string;
  billingKind: AccountBillingKind;
  monthlyUsd: number;
  costSource: SubscriptionCostSource;
  matchedScope: "account" | "planGroup" | "provider" | "none";
  overrideKey?: string;
}

export interface SubscriptionCostsSnapshot {
  schemaVersion: 1;
  updatedAt: string;
  overrides: SubscriptionCostOverrideConfig;
  effective: EffectiveAccountCostEntry[];
  totalMonthlyUsd: number;
  defaults: Readonly<Record<string, number>>;
  maxCostUsd: number;
}

export class SubscriptionCostValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SubscriptionCostValidationError";
  }
}

const VALID_PROVIDERS: ReadonlySet<ProviderKind> = new Set([
  "openai",
  "anthropic",
  "google",
  "antigravity",
  "openrouter",
  "local",
  "custom",
]);

const VALID_UPDATE_MODES = new Set<"replace" | "merge" | "reset">(["replace", "merge", "reset"]);

const ALLOWED_OVERRIDE_TOP_KEYS = new Set(["byAccountId", "byPlanGroup", "byProvider"]);
const ALLOWED_UPDATE_TOP_KEYS = new Set(["mode", "byAccountId", "byPlanGroup", "byProvider"]);
const FORBIDDEN_PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const PLAN_GROUP_PREFIX_REGEX =
  /^(openai|anthropic|google|antigravity|openrouter|local|custom):sub-/i;

function round2(value: number): number {
  const rounded = Math.round(value * 100) / 100;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function assertNotForbiddenProtoKey(key: string, fieldPath: string): void {
  if (FORBIDDEN_PROTO_KEYS.has(key) || FORBIDDEN_PROTO_KEYS.has(key.trim().toLowerCase())) {
    throw new SubscriptionCostValidationError(`Forbidden prototype key '${key}' in ${fieldPath}.`);
  }
}

function defineOwnProp<T>(target: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function assertSafeKeyNoSecretsOrPii(key: string, fieldPath: string): void {
  if (key.includes("@") || key.includes("/") || key.includes("\\")) {
    throw new SubscriptionCostValidationError(
      `Invalid key '${key}' in ${fieldPath}: emails and filesystem paths are not allowed.`,
    );
  }
  if (redactPotentialSecrets(key) !== key) {
    throw new SubscriptionCostValidationError(
      `Invalid key in ${fieldPath}: secret-like tokens are not allowed.`,
    );
  }
}

function validateAccountIdKey(raw: string, fieldPath: string): string {
  assertNotForbiddenProtoKey(raw, fieldPath);
  if (typeof raw !== "string" || !raw || raw !== raw.trim()) {
    throw new SubscriptionCostValidationError(
      `Invalid account ID '${String(raw)}' in ${fieldPath}: must be a trimmed non-empty identifier.`,
    );
  }
  assertSafeKeyNoSecretsOrPii(raw, fieldPath);
  try {
    return assertSafeAccountId(raw);
  } catch (err) {
    throw new SubscriptionCostValidationError(
      `Invalid account ID '${raw}' in ${fieldPath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

function validatePlanGroupKey(raw: string, fieldPath: string): string {
  assertNotForbiddenProtoKey(raw, fieldPath);
  if (typeof raw !== "string" || !raw || raw !== raw.trim()) {
    throw new SubscriptionCostValidationError(
      `Invalid plan group '${String(raw)}' in ${fieldPath}: must be a trimmed non-empty identifier.`,
    );
  }
  if (raw === "." || raw === "..") {
    throw new SubscriptionCostValidationError(`Invalid plan group '${raw}' in ${fieldPath}.`);
  }
  assertSafeKeyNoSecretsOrPii(raw, fieldPath);
  const normalized = normalizePlanGroup(raw);
  if (!normalized || normalized !== raw) {
    throw new SubscriptionCostValidationError(
      `Invalid plan group '${raw}' in ${fieldPath}: must be 1-64 chars matching /^[a-z0-9][a-z0-9._:-]{0,63}$/i.`,
    );
  }
  return normalized;
}

function validateProviderKey(raw: string, fieldPath: string): ProviderKind {
  assertNotForbiddenProtoKey(raw, fieldPath);
  if (typeof raw !== "string" || !raw || raw !== raw.trim()) {
    throw new SubscriptionCostValidationError(`Invalid provider '${String(raw)}' in ${fieldPath}.`);
  }
  if (!VALID_PROVIDERS.has(raw as ProviderKind)) {
    throw new SubscriptionCostValidationError(
      `Invalid provider '${raw}' in ${fieldPath}. Expected one of: ${[...VALID_PROVIDERS].join(", ")}.`,
    );
  }
  return raw as ProviderKind;
}

function normalizeScopeInput(raw: string): SubscriptionCostScope {
  if (typeof raw !== "string") {
    throw new SubscriptionCostValidationError(
      "Cost scope must be one of: account, plan-group (planGroup), provider.",
    );
  }
  const trimmed = raw.trim();
  if (trimmed === "account") return "account";
  if (trimmed === "planGroup" || trimmed === "plan-group" || trimmed === "plan_group") {
    return "planGroup";
  }
  if (trimmed === "provider") return "provider";
  throw new SubscriptionCostValidationError(
    `Invalid cost scope '${trimmed}'. Expected one of: account, plan-group (planGroup), provider.`,
  );
}

/**
 * Validates a monthly subscription cost value in USD (`0..10_000`, finite number,
 * rounded to 2 decimal places).
 */
export function validateSubscriptionCostValue(raw: unknown, fieldPath: string): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    throw new SubscriptionCostValidationError(
      `Invalid cost value at '${fieldPath}': expected a finite number between 0 and ${MAX_SUBSCRIPTION_COST_USD}.`,
    );
  }
  if (raw < 0 || raw > MAX_SUBSCRIPTION_COST_USD) {
    throw new SubscriptionCostValidationError(
      `Cost value at '${fieldPath}' (${raw}) must be between 0 and ${MAX_SUBSCRIPTION_COST_USD} USD.`,
    );
  }
  return round2(raw);
}

/**
 * Strictly validates a subscription cost overrides object (`byAccountId`, `byPlanGroup`,
 * `byProvider`). Rejects non-plain objects, unknown top-level keys, prototype-pollution keys,
 * invalid identifiers, emails/paths/secrets, non-finite or out-of-range numbers, and
 * payloads exceeding `MAX_COST_OVERRIDE_ENTRIES` (128).
 */
export function validateSubscriptionCostOverrides(
  raw: unknown,
  options?: { allowNullDeletions?: boolean },
): {
  byAccountId: Record<string, number | null>;
  byPlanGroup: Record<string, number | null>;
  byProvider: Partial<Record<ProviderKind, number | null>>;
} {
  if (!isPlainObject(raw)) {
    throw new SubscriptionCostValidationError(
      "Subscription cost overrides must be a plain JSON object.",
    );
  }

  const allowNullDeletions = options?.allowNullDeletions === true;
  const topKeys = Object.getOwnPropertyNames(raw);
  for (const key of topKeys) {
    assertNotForbiddenProtoKey(key, "overrides");
    if (!ALLOWED_OVERRIDE_TOP_KEYS.has(key)) {
      throw new SubscriptionCostValidationError(
        `Unknown top-level field '${key}' in subscription cost overrides. Allowed fields: byAccountId, byPlanGroup, byProvider.`,
      );
    }
  }

  const byAccountId: Record<string, number | null> = {};
  const byPlanGroup: Record<string, number | null> = {};
  const byProvider: Partial<Record<ProviderKind, number | null>> = {};
  let totalEntries = 0;

  const parseSection = <TKey extends string>(
    sectionRaw: unknown,
    sectionName: string,
    validateKey: (key: string, fieldPath: string) => TKey,
    target: Record<string, number | null>,
  ): void => {
    if (sectionRaw === undefined) return;
    if (!isPlainObject(sectionRaw)) {
      throw new SubscriptionCostValidationError(
        `Field '${sectionName}' must be a plain JSON object.`,
      );
    }
    const keys = Object.getOwnPropertyNames(sectionRaw);
    for (const key of keys) {
      const fieldPath = `${sectionName}.${key}`;
      const validKey = validateKey(key, fieldPath);
      const val = sectionRaw[key];
      totalEntries += 1;
      if (totalEntries > MAX_COST_OVERRIDE_ENTRIES) {
        throw new SubscriptionCostValidationError(
          `Subscription cost overrides exceed maximum of ${MAX_COST_OVERRIDE_ENTRIES} entries.`,
        );
      }
      if (val === null) {
        if (!allowNullDeletions) {
          throw new SubscriptionCostValidationError(
            `Null deletion at '${fieldPath}' is only allowed in merge mode.`,
          );
        }
        defineOwnProp(target, validKey, null);
      } else {
        defineOwnProp(target, validKey, validateSubscriptionCostValue(val, fieldPath));
      }
    }
  };

  parseSection(raw.byAccountId, "byAccountId", validateAccountIdKey, byAccountId);
  parseSection(raw.byPlanGroup, "byPlanGroup", validatePlanGroupKey, byPlanGroup);
  parseSection(
    raw.byProvider,
    "byProvider",
    validateProviderKey,
    byProvider as Record<string, number | null>,
  );

  return { byAccountId, byPlanGroup, byProvider };
}

/**
 * Classifies a CLI cost target into `provider`, `planGroup`, or `account`.
 * Accepts CLI scope aliases (`plan-group` -> `planGroup`).
 */
export function classifyCostTarget(
  target: string,
  accounts: readonly AccountRecord[],
  explicitScope?: SubscriptionCostScope | "plan-group",
): { scope: SubscriptionCostScope; key: string } {
  if (typeof target !== "string" || !target.trim()) {
    throw new SubscriptionCostValidationError("Cost target must be a non-empty string.");
  }
  const trimmed = target.trim();
  assertNotForbiddenProtoKey(trimmed, "target");

  if (explicitScope !== undefined) {
    const scope = normalizeScopeInput(explicitScope);
    if (scope === "provider") {
      return {
        scope: "provider",
        key: validateProviderKey(trimmed.toLowerCase(), "target"),
      };
    }
    if (scope === "planGroup") {
      return {
        scope: "planGroup",
        key: validatePlanGroupKey(trimmed, "target"),
      };
    }
    return {
      scope: "account",
      key: validateAccountIdKey(trimmed, "target"),
    };
  }

  if (VALID_PROVIDERS.has(trimmed as ProviderKind)) {
    return { scope: "provider", key: trimmed as ProviderKind };
  }

  const matchedAccountGroup = accounts.find((acc) => {
    const norm = normalizePlanGroup(acc.planGroup);
    return norm !== undefined && (acc.planGroup === trimmed || norm === trimmed);
  });
  if (matchedAccountGroup) {
    return {
      scope: "planGroup",
      key: validatePlanGroupKey(trimmed, "target"),
    };
  }

  if (PLAN_GROUP_PREFIX_REGEX.test(trimmed)) {
    return {
      scope: "planGroup",
      key: validatePlanGroupKey(trimmed, "target"),
    };
  }

  return {
    scope: "account",
    key: validateAccountIdKey(trimmed, "target"),
  };
}

function copyCleanNumbers(src: Record<string, number> | undefined): Record<string, number> {
  const out: Record<string, number> = {};
  if (!src) return out;
  for (const key of Object.keys(src)) {
    if (FORBIDDEN_PROTO_KEYS.has(key) || FORBIDDEN_PROTO_KEYS.has(key.toLowerCase())) continue;
    const v = src[key];
    if (typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= MAX_SUBSCRIPTION_COST_USD) {
      defineOwnProp(out, key, round2(v));
    }
  }
  return out;
}

function buildCleanPersistedConfig(maps: {
  byAccountId: Record<string, number>;
  byPlanGroup: Record<string, number>;
  byProvider: Partial<Record<ProviderKind, number>>;
}): SubscriptionCostOverrideConfig {
  const hasAccount = Object.keys(maps.byAccountId).length > 0;
  const hasPlanGroup = Object.keys(maps.byPlanGroup).length > 0;
  const hasProvider = Object.keys(maps.byProvider).length > 0;
  if (!hasAccount && !hasPlanGroup && !hasProvider) {
    return {};
  }
  return {
    schemaVersion: 1,
    ...(hasAccount ? { byAccountId: maps.byAccountId } : {}),
    ...(hasPlanGroup ? { byPlanGroup: maps.byPlanGroup } : {}),
    ...(hasProvider ? { byProvider: maps.byProvider } : {}),
  };
}

/**
 * Atomically persists subscription cost overrides to `$HEADRACE_HOME/subscription-costs.json`
 * under `withVaultLock`, enforcing symlink checks, `0600` permissions, `O_NOFOLLOW`, `fsync`,
 * and atomic rename via `writeJsonAtomic`.
 */
export async function saveSubscriptionCostOverrides(
  store: HeadraceStore,
  update: SubscriptionCostUpdateInput,
): Promise<SubscriptionCostOverrideConfig> {
  if (!isPlainObject(update)) {
    throw new SubscriptionCostValidationError(
      "Subscription cost update payload must be a plain JSON object.",
    );
  }

  for (const key of Object.getOwnPropertyNames(update)) {
    assertNotForbiddenProtoKey(key, "update");
    if (!ALLOWED_UPDATE_TOP_KEYS.has(key)) {
      throw new SubscriptionCostValidationError(
        `Unknown top-level field '${key}' in subscription cost update. Allowed fields: mode, byAccountId, byPlanGroup, byProvider.`,
      );
    }
  }

  const mode = update.mode === undefined ? "merge" : update.mode;
  if (typeof mode !== "string" || !VALID_UPDATE_MODES.has(mode as "replace" | "merge" | "reset")) {
    throw new SubscriptionCostValidationError(
      `Invalid update mode '${String(update.mode)}'. Expected one of: replace, merge, reset.`,
    );
  }

  const overrideInput: Record<string, unknown> = {};
  if (update.byAccountId !== undefined) overrideInput.byAccountId = update.byAccountId;
  if (update.byPlanGroup !== undefined) overrideInput.byPlanGroup = update.byPlanGroup;
  if (update.byProvider !== undefined) overrideInput.byProvider = update.byProvider;

  const validated = validateSubscriptionCostOverrides(overrideInput, {
    allowNullDeletions: mode === "merge" || mode === "reset",
  });

  assertNotSymlink(store.homeDir);
  store.initDirs();

  return withVaultLock(store.locksDir, "subscription-costs", async () => {
    const costsPath = resolveSubscriptionCostsPath(store);
    assertNotSymlink(store.homeDir);
    assertNotSymlink(costsPath);

    try {
      const existingStat = fs.lstatSync(costsPath);
      if (!existingStat.isFile()) {
        throw new Error(`Refusing to overwrite non-regular subscription costs file: ${costsPath}`);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        throw err;
      }
    }

    let clean: SubscriptionCostOverrideConfig;
    if (mode === "reset") {
      clean = {};
    } else if (mode === "replace") {
      const nextAccount: Record<string, number> = {};
      const nextGroup: Record<string, number> = {};
      const nextProvider: Partial<Record<ProviderKind, number>> = {};

      for (const [k, v] of Object.entries(validated.byAccountId)) {
        if (typeof v === "number") defineOwnProp(nextAccount, k, v);
      }
      for (const [k, v] of Object.entries(validated.byPlanGroup)) {
        if (typeof v === "number") {
          const lower = k.toLowerCase();
          for (const existingKey of Object.keys(nextGroup)) {
            if (existingKey.toLowerCase() === lower) {
              delete nextGroup[existingKey];
            }
          }
          defineOwnProp(nextGroup, k, v);
        }
      }
      for (const [k, v] of Object.entries(validated.byProvider)) {
        if (typeof v === "number") {
          defineOwnProp(nextProvider as Record<string, number>, k, v);
        }
      }

      clean = buildCleanPersistedConfig({
        byAccountId: nextAccount,
        byPlanGroup: nextGroup,
        byProvider: nextProvider,
      });
    } else {
      const existing = loadSubscriptionCostOverrides(store);
      const nextAccount = copyCleanNumbers(existing.byAccountId);
      const nextGroup = copyCleanNumbers(existing.byPlanGroup);
      const nextProvider = copyCleanNumbers(
        existing.byProvider as Record<string, number> | undefined,
      ) as Partial<Record<ProviderKind, number>>;

      const applyPatch = (
        target: Record<string, number>,
        patch: Record<string, number | null>,
        caseInsensitive = false,
      ): void => {
        for (const [k, v] of Object.entries(patch)) {
          if (caseInsensitive) {
            const lower = k.toLowerCase();
            for (const existingKey of Object.keys(target)) {
              if (existingKey.toLowerCase() === lower) {
                delete target[existingKey];
              }
            }
          }
          if (v === null) {
            delete target[k];
          } else {
            defineOwnProp(target, k, v);
          }
        }
      };

      applyPatch(nextAccount, validated.byAccountId);
      applyPatch(nextGroup, validated.byPlanGroup, true);
      applyPatch(
        nextProvider as Record<string, number>,
        validated.byProvider as Record<string, number | null>,
      );

      const mergedCount =
        Object.keys(nextAccount).length +
        Object.keys(nextGroup).length +
        Object.keys(nextProvider).length;
      if (mergedCount > MAX_COST_OVERRIDE_ENTRIES) {
        throw new SubscriptionCostValidationError(
          `Merged subscription cost overrides (${mergedCount}) exceed maximum of ${MAX_COST_OVERRIDE_ENTRIES} entries.`,
        );
      }

      clean = buildCleanPersistedConfig({
        byAccountId: nextAccount,
        byPlanGroup: nextGroup,
        byProvider: nextProvider,
      });
    }

    writeJsonAtomic(costsPath, clean);
    return clean;
  });
}

function buildScopedPatch(
  scopeInput: SubscriptionCostScope | "plan-group",
  key: string,
  value: number | null,
): SubscriptionCostUpdateInput {
  const scope = normalizeScopeInput(scopeInput);
  if (scope === "account") {
    const validKey = validateAccountIdKey(key, "byAccountId");
    const map: Record<string, number | null> = {};
    defineOwnProp(map, validKey, value);
    return { mode: "merge", byAccountId: map };
  }
  if (scope === "planGroup") {
    const validKey = validatePlanGroupKey(key, "byPlanGroup");
    const map: Record<string, number | null> = {};
    defineOwnProp(map, validKey, value);
    return { mode: "merge", byPlanGroup: map };
  }
  const validKey = validateProviderKey(key.trim().toLowerCase(), "byProvider");
  const map: Partial<Record<ProviderKind, number | null>> = {};
  defineOwnProp(map as Record<string, number | null>, validKey, value);
  return { mode: "merge", byProvider: map };
}

/**
 * Sets a single subscription cost override atomically.
 */
export async function setSubscriptionCostOverride(
  store: HeadraceStore,
  scope: SubscriptionCostScope,
  key: string,
  usd: number,
): Promise<SubscriptionCostOverrideConfig> {
  const validUsd = validateSubscriptionCostValue(usd, `${scope}.${key}`);
  return saveSubscriptionCostOverrides(store, buildScopedPatch(scope, key, validUsd));
}

/**
 * Resets either a single scoped override or all subscription cost overrides atomically.
 */
export async function resetSubscriptionCostOverrides(
  store: HeadraceStore,
  target?: { scope: SubscriptionCostScope; key: string },
): Promise<SubscriptionCostOverrideConfig> {
  if (!target) {
    return saveSubscriptionCostOverrides(store, { mode: "reset" });
  }
  return saveSubscriptionCostOverrides(store, buildScopedPatch(target.scope, target.key, null));
}

function sanitizeCostDisplayText(raw: unknown, homeDir?: string, maxLen = 96): string {
  if (typeof raw !== "string" || !raw) return "";
  const homeScrubbed = redactLocalPathsInTelemetryText(raw, homeDir);
  const cleaned = scrubSensitiveTelemetryText(homeScrubbed)
    .replace(/(?:~\/[^\s,;:'"()[\]{}]+)/g, "<redacted-path>")
    .replace(
      /(?:^|(?<=[\s(["'`=]))\/(?:Users|home|private|var|tmp|etc|opt|mnt|root|Volumes)\/[^\s,;:'"()[\]{}]+/gi,
      "<redacted-path>",
    )
    .replace(/[A-Za-z]:\\[^\s,;:'"()[\]{}]+/g, "<redacted-path>")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.slice(0, maxLen);
}

function sanitizeSafeCostAccountId(raw: unknown, homeDir?: string): string {
  const scrubbed = sanitizeCostDisplayText(raw, homeDir, 80).replace(/[^a-zA-Z0-9._:-]/g, "_");
  if (!scrubbed || FORBIDDEN_PROTO_KEYS.has(scrubbed) || scrubbed === "." || scrubbed === "..") {
    return "unknown";
  }
  return scrubbed;
}

function isPrimaryAccountCandidate(account: AccountRecord): boolean {
  const idLower = account.id.trim().toLowerCase();
  const labelLower = account.label.trim().toLowerCase();
  return (
    idLower === "claude-code-primary" ||
    account.useHostHome === true ||
    /(?:^|[-_])(primary|default|host)$/.test(idLower) ||
    /\(default\)|\bprimary\b/.test(labelLower)
  );
}

function lookupOwnOverrideEntry(
  map: Record<string, number> | undefined,
  key: string | undefined,
  caseInsensitive = false,
): { key: string; value: number } | undefined {
  if (
    !map ||
    !key ||
    FORBIDDEN_PROTO_KEYS.has(key) ||
    FORBIDDEN_PROTO_KEYS.has(key.toLowerCase())
  ) {
    return undefined;
  }
  if (Object.hasOwn(map, key)) {
    const val = map[key];
    if (
      typeof val === "number" &&
      Number.isFinite(val) &&
      val >= 0 &&
      val <= MAX_SUBSCRIPTION_COST_USD
    ) {
      return { key, value: round2(val) };
    }
  }
  if (caseInsensitive) {
    const lower = key.toLowerCase();
    for (const k of Object.keys(map)) {
      if (FORBIDDEN_PROTO_KEYS.has(k) || FORBIDDEN_PROTO_KEYS.has(k.toLowerCase())) continue;
      if (k.toLowerCase() === lower) {
        const val = map[k];
        if (
          typeof val === "number" &&
          Number.isFinite(val) &&
          val >= 0 &&
          val <= MAX_SUBSCRIPTION_COST_USD
        ) {
          return { key: k, value: round2(val) };
        }
      }
    }
  }
  return undefined;
}

function sanitizeOverridesForSnapshot(
  overrides: SubscriptionCostOverrideConfig | undefined,
): SubscriptionCostOverrideConfig {
  if (!overrides || typeof overrides !== "object") return {};
  const byAccountId: Record<string, number> = {};
  if (overrides.byAccountId && typeof overrides.byAccountId === "object") {
    for (const [key, val] of Object.entries(copyCleanNumbers(overrides.byAccountId))) {
      try {
        validateAccountIdKey(key, "byAccountId");
        defineOwnProp(byAccountId, key, val);
      } catch {
        // Drop invalid, PII-bearing, or secret-like account keys before returning snapshot.
      }
    }
  }
  const byPlanGroup: Record<string, number> = {};
  if (overrides.byPlanGroup && typeof overrides.byPlanGroup === "object") {
    for (const [key, val] of Object.entries(copyCleanNumbers(overrides.byPlanGroup))) {
      try {
        validatePlanGroupKey(key, "byPlanGroup");
        defineOwnProp(byPlanGroup, key, val);
      } catch {
        // Drop invalid, PII-bearing, or secret-like planGroup keys before returning snapshot.
      }
    }
  }
  const byProvider: Partial<Record<ProviderKind, number>> = {};
  if (overrides.byProvider && typeof overrides.byProvider === "object") {
    for (const key of Object.keys(overrides.byProvider)) {
      if (!VALID_PROVIDERS.has(key as ProviderKind)) continue;
      const val = (overrides.byProvider as Record<string, unknown>)[key];
      if (
        typeof val === "number" &&
        Number.isFinite(val) &&
        val >= 0 &&
        val <= MAX_SUBSCRIPTION_COST_USD
      ) {
        defineOwnProp(byProvider as Record<string, number>, key, round2(val));
      }
    }
  }
  return buildCleanPersistedConfig({ byAccountId, byPlanGroup, byProvider });
}

/**
 * Computes effective monthly USD costs per account using exact priority
 * `byAccountId > byPlanGroup > local_free/api_payg > byProvider > inferred`,
 * deduplicating shared `planGroup` accounts identically to `computeSubscriptionRoiAnalytics`
 * and scrubbing all display labels for zero-PII safety.
 */
export function buildEffectiveSubscriptionCostsView(params: {
  accounts: readonly AccountRecord[];
  overrides: SubscriptionCostOverrideConfig;
  nowMs?: number;
  homeDir?: string;
}): SubscriptionCostsSnapshot {
  const cleanOverrides = sanitizeOverridesForSnapshot(params.overrides);
  const updatedAt = new Date(params.nowMs ?? Date.now()).toISOString();
  const homeDir = params.homeDir;

  interface PreparedCostEntry {
    idx: number;
    account: AccountRecord;
    entry: EffectiveAccountCostEntry;
    planGroupScope?: string;
  }

  const prepared: PreparedCostEntry[] = params.accounts.map((account, idx) => {
    const safeAccountId = sanitizeSafeCostAccountId(account.id, homeDir);
    const safeLabel = sanitizeCostDisplayText(account.label, homeDir, 96) || safeAccountId;
    const safePlanName = account.planName
      ? sanitizeCostDisplayText(account.planName, homeDir, 64) || undefined
      : undefined;
    const rawNormalizedGroup = normalizePlanGroup(account.planGroup);
    const safePlanGroup =
      rawNormalizedGroup && redactPotentialSecrets(rawNormalizedGroup) === rawNormalizedGroup
        ? rawNormalizedGroup
        : undefined;
    const provider: ProviderKind = VALID_PROVIDERS.has(account.provider)
      ? account.provider
      : "custom";

    let monthlyUsd: number;
    let costSource: SubscriptionCostSource;
    let matchedScope: EffectiveAccountCostEntry["matchedScope"] = "none";
    let overrideKey: string | undefined;

    const byAccount = lookupOwnOverrideEntry(cleanOverrides.byAccountId, account.id);
    if (byAccount !== undefined) {
      monthlyUsd = byAccount.value;
      costSource = "configured";
      matchedScope = "account";
      overrideKey = byAccount.key;
    } else {
      const byPlanGroup = lookupOwnOverrideEntry(cleanOverrides.byPlanGroup, safePlanGroup, true);
      if (byPlanGroup !== undefined) {
        monthlyUsd = byPlanGroup.value;
        costSource = "configured";
        matchedScope = "planGroup";
        overrideKey = byPlanGroup.key;
      } else if (account.billingKind === "local_free" || provider === "local") {
        monthlyUsd = DEFAULT_SUBSCRIPTION_MONTHLY_COSTS_USD.local_free ?? 0;
        costSource = "local_free";
      } else if (account.billingKind === "api_payg") {
        monthlyUsd = 0;
        costSource = "api_payg";
      } else {
        const byProvider = lookupOwnOverrideEntry(
          cleanOverrides.byProvider as Record<string, number> | undefined,
          provider,
        );
        if (byProvider !== undefined) {
          monthlyUsd = byProvider.value;
          costSource = "configured";
          matchedScope = "provider";
          overrideKey = byProvider.key;
        } else {
          const inferred = resolveSubscriptionMonthlyCostUsd(
            {
              accountId: safeAccountId,
              provider,
              planName: safePlanName,
              planGroup: safePlanGroup,
              billingKind: account.billingKind,
            },
            undefined,
          );
          monthlyUsd = inferred.monthlyUsd;
          costSource = inferred.costSource;
        }
      }
    }

    return {
      idx,
      account,
      planGroupScope: safePlanGroup ? `${provider}:${safePlanGroup.toLowerCase()}` : undefined,
      entry: {
        accountId: safeAccountId,
        label: safeLabel,
        provider,
        ...(safePlanName ? { planName: safePlanName } : {}),
        ...(safePlanGroup ? { planGroup: safePlanGroup } : {}),
        billingKind: account.billingKind,
        monthlyUsd: round2(monthlyUsd),
        costSource,
        matchedScope,
        ...(overrideKey ? { overrideKey } : {}),
      },
    };
  });

  // Deduplicate shared fixed-cost subscriptions across same `accountId` or `(provider, planGroup)`
  // matching `computeSubscriptionRoiAnalytics`: charge fixed subscription once, mark siblings
  // `shared_plan_group` with `monthlyUsd: 0`.
  const parent = prepared.map((_, i) => i);
  const findRoot = (i: number): number => {
    let cur = i;
    while (parent[cur] !== cur) {
      const next = parent[cur] ?? cur;
      parent[cur] = parent[next] ?? next;
      cur = parent[cur] ?? cur;
    }
    return cur;
  };
  const unionRoots = (a: number, b: number): void => {
    const ra = findRoot(a);
    const rb = findRoot(b);
    if (ra !== rb) parent[rb] = ra;
  };

  const firstByAccountId = new Map<string, number>();
  const firstByPlanGroupScope = new Map<string, number>();

  for (const item of prepared) {
    if (item.entry.costSource === "local_free" || item.entry.costSource === "api_payg") {
      continue;
    }
    const prevAcc = firstByAccountId.get(item.entry.accountId);
    if (prevAcc !== undefined) {
      unionRoots(prevAcc, item.idx);
    } else {
      firstByAccountId.set(item.entry.accountId, item.idx);
    }
    if (item.planGroupScope !== undefined) {
      const prevGrp = firstByPlanGroupScope.get(item.planGroupScope);
      if (prevGrp !== undefined) {
        unionRoots(prevGrp, item.idx);
      } else {
        firstByPlanGroupScope.set(item.planGroupScope, item.idx);
      }
    }
  }

  const groups = new Map<number, PreparedCostEntry[]>();
  for (const item of prepared) {
    if (item.entry.costSource === "local_free" || item.entry.costSource === "api_payg") {
      continue;
    }
    const root = findRoot(item.idx);
    const list = groups.get(root);
    if (list) list.push(item);
    else groups.set(root, [item]);
  }

  const scopeRank = (scope: EffectiveAccountCostEntry["matchedScope"]): number => {
    if (scope === "account") return 0;
    if (scope === "planGroup") return 1;
    if (scope === "provider") return 2;
    return 3;
  };

  for (const members of groups.values()) {
    if (members.length <= 1) continue;
    const sorted = [...members].sort((a, b) => {
      const aCfg = a.entry.costSource === "configured" ? 0 : 1;
      const bCfg = b.entry.costSource === "configured" ? 0 : 1;
      if (aCfg !== bCfg) return aCfg - bCfg;
      const aScope = scopeRank(a.entry.matchedScope);
      const bScope = scopeRank(b.entry.matchedScope);
      if (aScope !== bScope) return aScope - bScope;
      const aPrimary = isPrimaryAccountCandidate(a.account) ? 0 : 1;
      const bPrimary = isPrimaryAccountCandidate(b.account) ? 0 : 1;
      if (aPrimary !== bPrimary) return aPrimary - bPrimary;
      const idCmp = a.entry.accountId.localeCompare(b.entry.accountId);
      return idCmp !== 0 ? idCmp : a.idx - b.idx;
    });
    const winner = sorted[0];
    if (!winner) continue;
    for (const member of members) {
      if (member.idx !== winner.idx) {
        const { overrideKey: _dropped, ...rest } = member.entry;
        member.entry = {
          ...rest,
          monthlyUsd: 0,
          costSource: "shared_plan_group",
          matchedScope: "none",
        };
      }
    }
  }

  const effective = prepared.map((p) => p.entry);
  const totalMonthlyUsd = round2(effective.reduce((sum, item) => sum + item.monthlyUsd, 0));

  return {
    schemaVersion: 1,
    updatedAt,
    overrides: cleanOverrides,
    effective,
    totalMonthlyUsd,
    defaults: DEFAULT_SUBSCRIPTION_MONTHLY_COSTS_USD,
    maxCostUsd: MAX_SUBSCRIPTION_COST_USD,
  };
}

function padCell(value: string, width: number, align: "left" | "right" = "left"): string {
  const str = value.length > width ? `${value.slice(0, Math.max(1, width - 1))}…` : value;
  return align === "right" ? str.padStart(width, " ") : str.padEnd(width, " ");
}

function formatSourceTag(entry: EffectiveAccountCostEntry): string {
  switch (entry.costSource) {
    case "configured":
      return entry.matchedScope !== "none" ? `cfg (${entry.matchedScope})` : "cfg";
    case "inferred":
      return "est";
    case "shared_plan_group":
      return "shared";
    case "local_free":
      return "free";
    case "api_payg":
      return "PAYG";
  }
}

/**
 * Formats a `SubscriptionCostsSnapshot` as an aligned zero-dependency ASCII table
 * showing Account ID, Label, Provider, Billing/Source, Monthly USD, Active Overrides,
 * and Total Monthly Budget.
 */
export function formatSubscriptionCostsTable(snapshot: SubscriptionCostsSnapshot): string {
  const lines: string[] = [];
  lines.push("Headrace Subscription Costs & Monthly Budget");

  if (snapshot.effective.length === 0) {
    lines.push(
      "No pool accounts found. Run `headrace discover` or `headrace sync-local --apply`, or set provider/plan-group overrides directly.",
    );
  } else {
    const headers = [
      { title: "Account ID", width: 24, align: "left" as const },
      { title: "Label", width: 24, align: "left" as const },
      { title: "Provider", width: 11, align: "left" as const },
      { title: "Billing / Source", width: 16, align: "left" as const },
      { title: "Monthly USD", width: 12, align: "right" as const },
    ];

    lines.push("");
    lines.push(headers.map((h) => padCell(h.title, h.width, h.align)).join("  "));
    lines.push(headers.map((h) => "-".repeat(h.width)).join("  "));

    for (const row of snapshot.effective) {
      const usdStr = `$${row.monthlyUsd.toFixed(2)}`;
      const cells = [
        padCell(row.accountId, headers[0]?.width ?? 24, "left"),
        padCell(row.label, headers[1]?.width ?? 24, "left"),
        padCell(row.provider, headers[2]?.width ?? 11, "left"),
        padCell(formatSourceTag(row), headers[3]?.width ?? 16, "left"),
        padCell(usdStr, headers[4]?.width ?? 12, "right"),
      ];
      lines.push(cells.join("  "));
    }
  }

  const overrideLines: string[] = [];
  if (snapshot.overrides.byAccountId) {
    for (const [k, v] of Object.entries(snapshot.overrides.byAccountId)) {
      overrideLines.push(`  account:${k} = $${v.toFixed(2)}/mo`);
    }
  }
  if (snapshot.overrides.byPlanGroup) {
    for (const [k, v] of Object.entries(snapshot.overrides.byPlanGroup)) {
      overrideLines.push(`  planGroup:${k} = $${v.toFixed(2)}/mo`);
    }
  }
  if (snapshot.overrides.byProvider) {
    for (const [k, v] of Object.entries(snapshot.overrides.byProvider)) {
      if (typeof v === "number") {
        overrideLines.push(`  provider:${k} = $${v.toFixed(2)}/mo`);
      }
    }
  }

  lines.push("");
  if (overrideLines.length > 0) {
    lines.push(`Active Overrides (${overrideLines.length}):`);
    lines.push(...overrideLines);
  } else {
    lines.push("Active Overrides: none (using inferred plan defaults)");
  }

  lines.push(`Total Monthly Budget: $${snapshot.totalMonthlyUsd.toFixed(2)}/mo`);
  return lines.join("\n");
}
