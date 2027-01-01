import type { IncomingMessage, ServerResponse } from "node:http";
import os from "node:os";
import {
  type AccountAuthDiagnostics,
  type AccountHealthState,
  type AccountRecord,
  type AuthBroker,
  type AuthHealthSupervisorReport,
  type LocalTelemetrySnapshot,
  type ProviderKind,
  assertSafeAccountId,
  buildAuthHealthReport,
  buildSafeAccountIdMap,
  projectSafeAuthHealthReport,
  sanitizePoolAccountId,
  scrubAuthHealthText,
  selectClearableStaleAuthAccountIds,
} from "@headrace/core";

const AUTH_HEALTH_PATH = "/api/auth/health";
const AUTH_VERIFY_PATH = "/api/auth/verify";

const ALLOWED_HEALTH_QUERY_PARAMS = new Set(["refresh"]);
const EMPTY_QUERY_PARAMS = new Set<string>();
const ALLOWED_VERIFY_BODY_KEYS = new Set(["accountId", "clearStaleFailures"]);

const FORBIDDEN_PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const FORBIDDEN_HOST_PATH_KEYS = new Set([
  "cwd",
  "home",
  "path",
  "homedir",
  "workspacepath",
  "repodir",
  "configdir",
  "headracehome",
]);
const SAFE_KEY_DISPLAY_REGEX = /^[a-zA-Z0-9_.-]{1,40}$/;
const STRICT_ISO_TIMESTAMP_REGEX =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

const VALID_DIAG_PROVIDERS: ReadonlySet<ProviderKind> = new Set([
  "openai",
  "anthropic",
  "google",
  "antigravity",
  "openrouter",
  "local",
  "custom",
]);
const VALID_DIAG_HEALTH_STATES: ReadonlySet<AccountHealthState> = new Set([
  "healthy",
  "degraded",
  "throttled_burst",
  "throttled_weekly",
  "auth_refreshing",
  "auth_expired",
  "circuit_open",
  "disabled",
]);

const SAFE_RESPONSE_HEADERS: Record<string, string> = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
};

export interface AuthHealthServiceDeps {
  getAccounts: () => AccountRecord[];
  authBroker: AuthBroker;
  persistAuthState: boolean;
  getLocalTelemetry: (
    atMs: number,
    opts?: { forceRefresh?: boolean; windowHours?: number },
  ) => Promise<LocalTelemetrySnapshot>;
  probePoolNow: () => Promise<{
    probed: number;
    refreshed: number;
    transitions: string[];
    probedOkIds?: string[];
    probeAuthExpiredIds?: string[];
  }>;
  clearStaleAuthFailures: (accountIds: readonly string[], nowMs: number) => Promise<string[]>;
  homeDir?: string;
  nowMs?: () => number;
}

export interface AuthHealthHttpHelpers {
  sendJson: (
    res: ServerResponse,
    statusCode: number,
    body: unknown,
    extraHeaders?: Record<string, string>,
  ) => void;
  readJsonBody: (req: IncomingMessage) => Promise<Record<string, unknown>>;
  assertAdminAuthorized: (req: IncomingMessage) => void;
}

export type AuthHealthPayload = AuthHealthSupervisorReport & {
  persisted: boolean;
  transitions: string[];
  providerHealthMultipliers: Record<string, number>;
  diagnostics: ReturnType<AuthBroker["getDiagnostics"]>;
};

export interface AuthVerifyResult {
  verifiedAt: string;
  probed: number;
  refreshed: number;
  clearedAccountIds: string[];
  transitions: string[];
  report: AuthHealthPayload;
}

export interface AuthHealthService {
  getHealthPayload(opts?: { refresh?: boolean; nowMs?: number }): Promise<AuthHealthPayload>;
  handleHttpRequest(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    helpers: AuthHealthHttpHelpers,
  ): Promise<boolean>;
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      return true;
    }
  }
  return false;
}

function formatKeyForError(key: string): string {
  return SAFE_KEY_DISPLAY_REGEX.test(key) ? `'${key}'` : "supplied";
}

function parseStrictRawQueryParams(
  url: URL,
  allowedParams: ReadonlySet<string>,
  rawReqUrl?: string,
): { ok: true; values: Map<string, string> } | { ok: false; error: string } {
  const rawSearch = url.search;
  if (!rawSearch) {
    if (typeof rawReqUrl === "string" && rawReqUrl.includes("?")) {
      return { ok: false, error: "Malformed empty query string segment." };
    }
    return { ok: true, values: new Map() };
  }
  if (rawSearch === "?") {
    return { ok: false, error: "Malformed empty query string segment." };
  }

  const segments = rawSearch.slice(1).split("&");
  const seenLowerKeys = new Set<string>();
  const values = new Map<string, string>();

  for (const seg of segments) {
    if (seg.length === 0) {
      return { ok: false, error: "Malformed empty query parameter segment." };
    }
    const eqIdx = seg.indexOf("=");
    const rawKey = eqIdx >= 0 ? seg.slice(0, eqIdx) : seg;
    const rawVal = eqIdx >= 0 ? seg.slice(eqIdx + 1) : "";

    let key: string;
    let val: string;
    try {
      key = decodeURIComponent(rawKey.replace(/\+/g, " "));
      val = decodeURIComponent(rawVal.replace(/\+/g, " "));
    } catch {
      return { ok: false, error: "Malformed percent-encoding in query string." };
    }

    if (!key || hasControlChar(key) || hasControlChar(val)) {
      return { ok: false, error: "Invalid query parameter name or control character." };
    }

    const lower = key.trim().toLowerCase();
    if (FORBIDDEN_PROTO_KEYS.has(key) || FORBIDDEN_PROTO_KEYS.has(lower)) {
      return {
        ok: false,
        error: `Forbidden prototype query parameter ${formatKeyForError(key)}.`,
      };
    }
    if (FORBIDDEN_HOST_PATH_KEYS.has(lower)) {
      return {
        ok: false,
        error: `Forbidden host-path query parameter ${formatKeyForError(key)} is not allowed.`,
      };
    }
    if (seenLowerKeys.has(lower)) {
      return {
        ok: false,
        error: `Duplicate query parameter ${formatKeyForError(key)} is not allowed.`,
      };
    }
    seenLowerKeys.add(lower);

    if (!allowedParams.has(key)) {
      const allowedList = [...allowedParams].join(", ");
      return {
        ok: false,
        error: allowedList
          ? `Unknown query parameter ${formatKeyForError(key)}. Allowed: ${allowedList}.`
          : `Query parameter ${formatKeyForError(key)} is not allowed on this endpoint.`,
      };
    }

    values.set(key, val);
  }

  return { ok: true, values };
}

function parseRefreshQueryValue(
  raw: string | undefined,
): { ok: true; refresh: boolean } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true, refresh: false };
  const normalized = raw.trim().toLowerCase();
  if (normalized === "1" || normalized === "true") return { ok: true, refresh: true };
  if (normalized === "0" || normalized === "false") return { ok: true, refresh: false };
  return {
    ok: false,
    error: "Query parameter 'refresh' must be '1', '0', 'true', or 'false'.",
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function parseVerifyBody(
  rawBody: unknown,
): { ok: true; accountId?: string; clearStaleFailures: boolean } | { ok: false; error: string } {
  if (!isPlainObject(rawBody)) {
    return { ok: false, error: "Request body must be a plain JSON object." };
  }

  for (const key of Object.getOwnPropertyNames(rawBody)) {
    const lower = key.trim().toLowerCase();
    if (FORBIDDEN_PROTO_KEYS.has(key) || FORBIDDEN_PROTO_KEYS.has(lower)) {
      return { ok: false, error: `Forbidden prototype key ${formatKeyForError(key)} in body.` };
    }
    if (FORBIDDEN_HOST_PATH_KEYS.has(lower)) {
      return {
        ok: false,
        error: `Forbidden host-path field ${formatKeyForError(key)} is not allowed.`,
      };
    }
    if (!ALLOWED_VERIFY_BODY_KEYS.has(key)) {
      return {
        ok: false,
        error: `Unknown field ${formatKeyForError(key)} in body. Allowed: accountId, clearStaleFailures.`,
      };
    }
  }

  let accountId: string | undefined;
  if (Object.hasOwn(rawBody, "accountId") && rawBody.accountId !== undefined) {
    if (typeof rawBody.accountId !== "string" || hasControlChar(rawBody.accountId)) {
      return { ok: false, error: "Field 'accountId' must be a valid account identifier string." };
    }
    try {
      accountId = assertSafeAccountId(rawBody.accountId);
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : "Invalid 'accountId'.",
      };
    }
  }

  let clearStaleFailures = true;
  if (Object.hasOwn(rawBody, "clearStaleFailures") && rawBody.clearStaleFailures !== undefined) {
    if (typeof rawBody.clearStaleFailures !== "boolean") {
      return { ok: false, error: "Field 'clearStaleFailures' must be a boolean." };
    }
    clearStaleFailures = rawBody.clearStaleFailures;
  }

  return { ok: true, ...(accountId ? { accountId } : {}), clearStaleFailures };
}

function toRecordMultipliers(raw: Partial<Record<string, number>>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [key, val] of Object.entries(raw)) {
    if (typeof val === "number" && Number.isFinite(val)) {
      out[key] = val;
    }
  }
  return out;
}

function toStrictIsoOrUndefined(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || !STRICT_ISO_TIMESTAMP_REGEX.test(trimmed)) return undefined;
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}

function replaceUnsafeRawId(text: string, rawId: string, safeId: string): string {
  if (!text || !rawId || rawId === safeId) return text;
  if (text.trim() === rawId.trim()) return safeId;
  if (rawId.length >= 3 && text.includes(rawId)) {
    return text.split(rawId).join(safeId);
  }
  return text;
}

function scrubTransitionLine(
  rawTransition: string,
  rawToSafe: ReadonlyMap<string, string>,
  homeDir: string,
): string {
  let line = rawTransition;
  const colonIdx = line.indexOf(":");
  if (colonIdx > 0) {
    const rawPrefix = line.slice(0, colonIdx);
    const mapped = rawToSafe.get(rawPrefix);
    if (mapped && mapped !== rawPrefix) {
      line = `${mapped}${line.slice(colonIdx)}`;
    }
  }
  return scrubAuthHealthText(line, homeDir);
}

export function createAuthHealthService(deps: AuthHealthServiceDeps): AuthHealthService {
  const nowFn = deps.nowMs ?? (() => Date.now());
  const homeDir = deps.homeDir ?? os.homedir();

  let activeVerify: { key: string; promise: Promise<AuthVerifyResult> } | null = null;

  const assembleHealthPayload = (params: {
    accounts: AccountRecord[];
    transitions: string[];
    telemetry?: LocalTelemetrySnapshot;
    telemetryFailed: boolean;
    nowMs: number;
  }): AuthHealthPayload => {
    const { accounts, transitions, telemetry, telemetryFailed, nowMs } = params;
    const rawDiagnostics = deps.authBroker.getDiagnostics(accounts, nowMs);
    const rawToSafeAccountId = buildSafeAccountIdMap(
      accounts.map((a) => a.id),
      homeDir,
    );
    const rawReport = buildAuthHealthReport({
      accounts,
      diagnostics: rawDiagnostics,
      telemetry,
      nowMs,
      homeDir,
    });
    if (telemetryFailed) {
      rawReport.advisories.push(
        "Live local telemetry temporarily unavailable; showing pool auth state only.",
      );
    }
    const report = projectSafeAuthHealthReport(rawReport, homeDir);

    const safeDiagnostics: AccountAuthDiagnostics[] = rawDiagnostics.map((d, idx) => {
      const safeAccountId =
        rawToSafeAccountId.get(d.accountId) ?? sanitizePoolAccountId(d.accountId, idx + 1, homeDir);
      const safeLabelSource =
        typeof d.label === "string"
          ? replaceUnsafeRawId(d.label, d.accountId, safeAccountId)
          : safeAccountId;
      const safeLabel = scrubAuthHealthText(safeLabelSource, homeDir) || safeAccountId;
      const safeLastProbedAt = toStrictIsoOrUndefined(d.lastProbedAt);
      const safeLastRefreshedAt = toStrictIsoOrUndefined(d.lastRefreshedAt);
      const safeLastHealthMessage =
        typeof d.lastHealthMessage === "string"
          ? scrubAuthHealthText(
              replaceUnsafeRawId(d.lastHealthMessage, d.accountId, safeAccountId),
              homeDir,
            )
          : undefined;

      return {
        accountId: safeAccountId,
        label: safeLabel,
        provider: VALID_DIAG_PROVIDERS.has(d.provider) ? d.provider : "custom",
        configuredHealth: VALID_DIAG_HEALTH_STATES.has(d.configuredHealth)
          ? d.configuredHealth
          : "degraded",
        effectiveHealth: VALID_DIAG_HEALTH_STATES.has(d.effectiveHealth)
          ? d.effectiveHealth
          : "degraded",
        reliabilityScore:
          typeof d.reliabilityScore === "number" && Number.isFinite(d.reliabilityScore)
            ? Math.max(0, Math.min(1, d.reliabilityScore))
            : 0,
        consecutiveFailures:
          typeof d.consecutiveFailures === "number" && Number.isFinite(d.consecutiveFailures)
            ? Math.max(0, Math.floor(d.consecutiveFailures))
            : 0,
        consecutiveSuccesses:
          typeof d.consecutiveSuccesses === "number" && Number.isFinite(d.consecutiveSuccesses)
            ? Math.max(0, Math.floor(d.consecutiveSuccesses))
            : 0,
        circuitHalfOpen: d.circuitHalfOpen === true,
        cooldownRemainingMs:
          typeof d.cooldownRemainingMs === "number" && Number.isFinite(d.cooldownRemainingMs)
            ? Math.max(0, Math.round(d.cooldownRemainingMs))
            : 0,
        needsProactiveRefresh: d.needsProactiveRefresh === true,
        tokenTtlFractionRemaining:
          typeof d.tokenTtlFractionRemaining === "number" &&
          Number.isFinite(d.tokenTtlFractionRemaining)
            ? Math.max(0, Math.min(1, d.tokenTtlFractionRemaining))
            : null,
        providerHealthMultiplier:
          typeof d.providerHealthMultiplier === "number" &&
          Number.isFinite(d.providerHealthMultiplier)
            ? d.providerHealthMultiplier
            : 1,
        ...(safeLastProbedAt ? { lastProbedAt: safeLastProbedAt } : {}),
        ...(safeLastRefreshedAt ? { lastRefreshedAt: safeLastRefreshedAt } : {}),
        ...(safeLastHealthMessage !== undefined
          ? { lastHealthMessage: safeLastHealthMessage }
          : {}),
      };
    });
    const safeTransitions = transitions.map((t) =>
      scrubTransitionLine(t, rawToSafeAccountId, homeDir),
    );
    const providerHealthMultipliers = toRecordMultipliers(
      deps.authBroker.getProviderHealthMultipliers(nowMs),
    );

    return {
      persisted: deps.persistAuthState,
      transitions: safeTransitions,
      providerHealthMultipliers,
      diagnostics: safeDiagnostics,
      ...report,
    };
  };

  const fetchTelemetrySafe = async (
    atMs: number,
    forceRefresh: boolean,
  ): Promise<{ telemetry?: LocalTelemetrySnapshot; failed: boolean }> => {
    try {
      const telemetry = await deps.getLocalTelemetry(atMs, { forceRefresh });
      return { telemetry, failed: false };
    } catch {
      return { telemetry: undefined, failed: true };
    }
  };

  const runVerifyInternal = async (opts: {
    accountId?: string;
    clearStaleFailures: boolean;
  }): Promise<AuthVerifyResult> => {
    const preNowMs = nowFn();
    const preAccounts = deps.getAccounts();
    const preDiagnostics = deps.authBroker.getDiagnostics(preAccounts, preNowMs);
    const preLastProbedAt = new Map<string, string | undefined>(
      preAccounts.map((a) => [a.id, a.lastProbedAt]),
    );
    const preLastRefreshedAt = new Map<string, string | undefined>(
      preAccounts.map((a) => [a.id, a.lastRefreshedAt]),
    );
    const preTokenExpiresAt = new Map<string, string | undefined>(
      preAccounts.map((a) => [a.id, a.tokenExpiresAt]),
    );

    const probeResult = await deps.probePoolNow();
    const postProbeNowMs = nowFn();
    const { telemetry, failed: telemetryFailed } = await fetchTelemetrySafe(postProbeNowMs, true);

    const postAccounts = deps.getAccounts();
    const postTransitions = deps.authBroker.reconcileClock(postAccounts, postProbeNowMs);
    const postDiagnostics = deps.authBroker.getDiagnostics(postAccounts, postProbeNowMs);
    const combinedProbeTransitions = [...probeResult.transitions, ...postTransitions];

    let clearedAccountIds: string[] = [];
    if (opts.clearStaleFailures) {
      const candidateIds = selectClearableStaleAuthAccountIds({
        accounts: postAccounts,
        diagnostics: postDiagnostics,
        preDiagnostics,
        telemetry,
        accountId: opts.accountId,
        probedCount: probeResult.probed,
        refreshedCount: probeResult.refreshed,
        ...(probeResult.probedOkIds ? { probedOkIds: new Set(probeResult.probedOkIds) } : {}),
        ...(probeResult.probeAuthExpiredIds
          ? { probeAuthExpiredIds: new Set(probeResult.probeAuthExpiredIds) }
          : {}),
        preLastProbedAt,
        preLastRefreshedAt,
        preTokenExpiresAt,
        transitions: combinedProbeTransitions,
        preNowMs,
        nowMs: postProbeNowMs,
        homeDir,
      });
      if (candidateIds.length > 0) {
        // Defense-in-depth: never pass a disabled account to clearStaleAuthFailures.
        const currentById = new Map(deps.getAccounts().map((a) => [a.id, a]));
        const safeCandidateIds = candidateIds.filter(
          (id) => currentById.get(id)?.health !== "disabled",
        );
        if (safeCandidateIds.length > 0) {
          clearedAccountIds = await deps.clearStaleAuthFailures(safeCandidateIds, postProbeNowMs);
        }
      }
    }

    const finalNowMs = nowFn();
    const finalAccounts = deps.getAccounts();
    const finalReconcileTransitions = deps.authBroker.reconcileClock(finalAccounts, finalNowMs);
    const rawToSafeFinal = buildSafeAccountIdMap(
      finalAccounts.map((a) => a.id),
      homeDir,
    );
    const safeClearedAccountIds = clearedAccountIds.map(
      (id, idx) => rawToSafeFinal.get(id) ?? sanitizePoolAccountId(id, idx + 1, homeDir),
    );
    const allTransitions = [
      ...new Set([
        ...combinedProbeTransitions,
        ...finalReconcileTransitions,
        ...safeClearedAccountIds.map((safeId) => `${safeId}: stale_auth_cleared -> healthy`),
      ]),
    ];

    const report = assembleHealthPayload({
      accounts: finalAccounts,
      transitions: allTransitions,
      telemetry,
      telemetryFailed,
      nowMs: finalNowMs,
    });

    return {
      verifiedAt: new Date(finalNowMs).toISOString(),
      probed: probeResult.probed,
      refreshed: probeResult.refreshed,
      clearedAccountIds: safeClearedAccountIds,
      transitions: report.transitions,
      report,
    };
  };

  const runVerifySingleFlight = async (opts: {
    accountId?: string;
    clearStaleFailures: boolean;
  }): Promise<AuthVerifyResult> => {
    const key = `${opts.accountId ?? "*"}:${opts.clearStaleFailures ? "1" : "0"}`;
    while (activeVerify !== null) {
      if (activeVerify.key === key) {
        return activeVerify.promise;
      }
      await activeVerify.promise.catch(() => undefined);
    }

    const promise = runVerifyInternal(opts).finally(() => {
      if (activeVerify?.promise === promise) {
        activeVerify = null;
      }
    });
    activeVerify = { key, promise };
    return promise;
  };

  return {
    async getHealthPayload(opts): Promise<AuthHealthPayload> {
      const nowMs = opts?.nowMs ?? nowFn();
      const visibleAccounts = deps.getAccounts();
      const transitions = deps.authBroker.reconcileClock(visibleAccounts, nowMs);
      const { telemetry, failed: telemetryFailed } = await fetchTelemetrySafe(
        nowMs,
        opts?.refresh === true,
      );
      return assembleHealthPayload({
        accounts: visibleAccounts,
        transitions,
        telemetry,
        telemetryFailed,
        nowMs,
      });
    },

    async handleHttpRequest(req, res, url, helpers): Promise<boolean> {
      if (url.pathname === AUTH_HEALTH_PATH) {
        const method = (req.method ?? "GET").toUpperCase();
        if (method !== "GET") {
          helpers.sendJson(
            res,
            405,
            { error: `Method '${method}' not allowed on ${AUTH_HEALTH_PATH}. Use GET.` },
            { ...SAFE_RESPONSE_HEADERS, allow: "GET" },
          );
          return true;
        }

        const qp = parseStrictRawQueryParams(url, ALLOWED_HEALTH_QUERY_PARAMS, req.url);
        if (!qp.ok) {
          helpers.sendJson(res, 400, { error: qp.error }, SAFE_RESPONSE_HEADERS);
          return true;
        }

        const refreshRes = parseRefreshQueryValue(qp.values.get("refresh"));
        if (!refreshRes.ok) {
          helpers.sendJson(res, 400, { error: refreshRes.error }, SAFE_RESPONSE_HEADERS);
          return true;
        }

        const payload = await this.getHealthPayload({ refresh: refreshRes.refresh });
        helpers.sendJson(res, 200, payload, SAFE_RESPONSE_HEADERS);
        return true;
      }

      if (url.pathname === AUTH_VERIFY_PATH) {
        const method = (req.method ?? "GET").toUpperCase();
        if (method !== "POST") {
          helpers.sendJson(
            res,
            405,
            { error: `Method '${method}' not allowed on ${AUTH_VERIFY_PATH}. Use POST.` },
            { ...SAFE_RESPONSE_HEADERS, allow: "POST" },
          );
          return true;
        }

        // Fail-closed admin authorization before parsing query or reading body.
        helpers.assertAdminAuthorized(req);

        const qp = parseStrictRawQueryParams(url, EMPTY_QUERY_PARAMS, req.url);
        if (!qp.ok) {
          helpers.sendJson(res, 400, { error: qp.error }, SAFE_RESPONSE_HEADERS);
          return true;
        }

        const rawBody = await helpers.readJsonBody(req);
        const parsedBody = parseVerifyBody(rawBody);
        if (!parsedBody.ok) {
          helpers.sendJson(res, 400, { error: parsedBody.error }, SAFE_RESPONSE_HEADERS);
          return true;
        }

        const result = await runVerifySingleFlight({
          accountId: parsedBody.accountId,
          clearStaleFailures: parsedBody.clearStaleFailures,
        });
        helpers.sendJson(res, 200, result, SAFE_RESPONSE_HEADERS);
        return true;
      }

      return false;
    },
  };
}
