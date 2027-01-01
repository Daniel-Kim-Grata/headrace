import type { IncomingMessage, ServerResponse } from "node:http";
import os from "node:os";
import {
  type AccountAuthDiagnostics,
  type AccountRecord,
  type AccountTrajectoryForecast,
  type AuditEntry,
  type AuthHealthSupervisorReport,
  DEFAULT_EFFICIENCY_HOURS,
  type DrillHeadroomSignal,
  type DrillSpofEntry,
  type EfficiencyReport,
  type ForecastReport,
  type GuardrailsConfig,
  type HeadraceStore,
  type LocalTelemetrySnapshot,
  type NotificationEventKind,
  type NotificationsConfig,
  type NotificationsSummary,
  PLAYBOOK_IDS,
  type PlaybookApplyResult,
  type PlaybookDefinition,
  PlaybookError,
  type PlaybookEvaluationInput,
  type PlaybookId,
  type PlaybookPreview,
  type PlaybooksOverview,
  type PoolRunwayReport,
  type ResilienceDrillReport,
  type SafeNotificationsConfig,
  type SpilloverLedgerEntry,
  type StickyRoutingWindowStats,
  type SubscriptionCostOverrideConfig,
  type TelemetryHistoryPoint,
  applyPlaybook,
  assertValidPlaybookId,
  computePoolRunwayReport,
  createDefaultNotificationsConfig,
  evaluatePlaybooks,
  listPlaybookDefinitions,
  loadGuardrailsConfig,
  loadNotificationsConfig,
  loadSubscriptionCostOverrides,
  previewPlaybook,
  projectSafeNotificationsConfig,
  projectSafePlaybookApplyResult,
  projectSafePlaybookOverview,
  projectSafePlaybookPreview,
  readTelemetryHistoryPoints,
  scrubPlaybookText,
} from "@headrace/core";
import type { AuthHealthService } from "./authHealthService.js";
import type { DrillHeadroomSource, DrillReadinessSummary, DrillService } from "./drillService.js";
import type { EfficiencyService } from "./efficiencyService.js";
import type { ForecastService } from "./forecastService.js";
import type { GuardrailsService } from "./guardrailsService.js";
import { httpError } from "./httpError.js";

export const MAX_PLAYBOOK_BODY_BYTES = 16 * 1024;

const PLAYBOOKS_BASE_PATH = "/api/playbooks";
const PLAYBOOKS_PREFIX = "/api/playbooks/";

const SAFE_HEADERS: Record<string, string> = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
};

const FORBIDDEN_PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const FORBIDDEN_HOST_PATH_AND_EXEC_KEYS = new Set([
  "cwd",
  "home",
  "path",
  "homedir",
  "workspacepath",
  "repodir",
  "configdir",
  "headracehome",
  "outpath",
  "scanroots",
  "vaultdir",
  "file",
  "filepath",
  "command",
  "shell",
  "script",
  "exec",
  "args",
  "env",
  "hook",
  "hooks",
  "webhookurl",
  "apikey",
  "token",
  "secret",
]);

const ALLOWED_ACTION_BODY_KEYS = new Set(["respectPlanLimits"]);

const CRITICAL_FAILOVER_EVENTS: readonly NotificationEventKind[] = [
  "auth_expired",
  "quota_exhausted",
  "low_quota_critical",
  "guardrail_hard_budget",
];

// Strictly O(N) linear patterns — zero polynomial backtracking.
const SAFE_KEY_DISPLAY_REGEX = /^[a-zA-Z0-9_.-]{1,40}$/;
const SAFE_HTTP_METHOD_REGEX = /^[A-Z]{1,16}$/;
const SENSITIVE_KEY_NAME_REGEX =
  /(?:token|secret|password|passwd|apikey|api_key|authorization|bearer|cookie|credential|private_key|webhook)/i;
const SECRET_KEY_CHECK_REGEX =
  /(?:(?<![A-Za-z0-9])(?:hr_|sk-|sk_|rk_|pk_|gh[pousr]_|hf_|acct_|account_|org_|cus_|usr_|user_|sub_|proj_|sess_|workspace_)|hrgw_|github_pat_|glpat-|AIza|AKIA|ASIA|xox[baprs]-|ya29\.|xai-|gsk_|eyJ)/i;
const HEX_KEY_CHECK_REGEX = /[0-9a-f]{32,}/i;
const UUID_KEY_CHECK_REGEX =
  /(?<![A-Za-z0-9])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![A-Za-z0-9])/i;

export type PlaybookMutationTarget = "guardrails" | "notifications";

export interface PlaybookRequestOptions {
  respectPlanLimits?: boolean;
  nowMs?: number;
}

export interface PlaybooksServiceDeps {
  store: HeadraceStore;
  getAccounts: () => readonly AccountRecord[];
  getTrajectories?: (
    accounts: readonly AccountRecord[],
    nowMs: number,
  ) => Readonly<Record<string, AccountTrajectoryForecast>>;
  /** Read-only local telemetry provider; ALWAYS invoked with `forceRefresh: false`. */
  getLocalTelemetry?: (
    atMs: number,
    opts?: { forceRefresh?: boolean; windowHours?: number },
  ) => Promise<LocalTelemetrySnapshot> | LocalTelemetrySnapshot;
  getRunway?: (
    atMs: number,
  ) => Promise<PoolRunwayReport | undefined> | PoolRunwayReport | undefined;
  forecastService?: Pick<ForecastService, "getForecast">;
  getForecast?: (atMs: number) => Promise<ForecastReport | undefined> | ForecastReport | undefined;
  guardrailsService?: Pick<GuardrailsService, "getConfig">;
  getGuardrailsConfig?: () => GuardrailsConfig | undefined;
  getSafeNotificationsConfig?: () => SafeNotificationsConfig | NotificationsConfig | undefined;
  getNotificationsConfig?: () => SafeNotificationsConfig | NotificationsConfig | undefined;
  getNotificationsSummary?: (
    atMs: number,
  ) => Promise<NotificationsSummary | undefined> | NotificationsSummary | undefined;
  drillService?: Pick<DrillService, "runDrill" | "getReadinessSummary">;
  getDrillReport?: (
    atMs: number,
  ) => Promise<ResilienceDrillReport | undefined> | ResilienceDrillReport | undefined;
  getDrillReadinessSummary?: (
    atMs: number,
  ) => Promise<DrillReadinessSummary | undefined> | DrillReadinessSummary | undefined;
  /** Efficiency provider; ALWAYS invoked with `refresh: false`. */
  efficiencyService?: Pick<EfficiencyService, "getEfficiencyReport">;
  getEfficiencyReport?: (
    atMs: number,
  ) => Promise<EfficiencyReport | undefined> | EfficiencyReport | undefined;
  /** Auth health provider; ALWAYS invoked with `refresh: false`. */
  authHealthService?: Pick<AuthHealthService, "getHealthPayload">;
  getAuthHealthReport?: (
    atMs: number,
  ) => Promise<AuthHealthSupervisorReport | undefined> | AuthHealthSupervisorReport | undefined;
  getDiagnostics?: (
    atMs: number,
  ) =>
    | Promise<readonly AccountAuthDiagnostics[] | undefined>
    | readonly AccountAuthDiagnostics[]
    | undefined;
  getStickyRoutingSnapshot?: () => StickyRoutingWindowStats | undefined;
  getHostHeadroom?: (atMs: number) => DrillHeadroomSource | undefined;
  respectPlanLimits?: boolean;
  /** Invoked after a successful monotonic config apply so gateway caches can reload. */
  onConfigMutated?: (target: PlaybookMutationTarget) => Promise<void> | void;
  /** Optional audit emitter override (defaults to `deps.store.appendAudit`). */
  appendAudit?: (entry: AuditEntry) => Promise<void> | void;
  homeDir?: string;
  nowMs?: () => number;
}

export type PlaybookAdminAuthFn =
  | ((req: IncomingMessage, res: ServerResponse) => boolean)
  | ((req: IncomingMessage, res: ServerResponse) => void);

export interface PlaybooksHttpHelpers {
  sendJson: (
    res: ServerResponse,
    statusCode: number,
    body: unknown,
    extraHeaders?: Record<string, string>,
  ) => void;
  readJsonBody?: (req: IncomingMessage, maxBytes?: number) => Promise<Record<string, unknown>>;
  readOptionalJsonBody?: (
    req: IncomingMessage,
    maxBytes?: number,
  ) => Promise<Record<string, unknown>>;
  assertPoolAdminAuthorized?: PlaybookAdminAuthFn;
  assertAdminAuthorized?: PlaybookAdminAuthFn;
}

export interface PlaybooksService {
  listDefinitions(): PlaybookDefinition[];
  getOverview(opts?: PlaybookRequestOptions): Promise<PlaybooksOverview>;
  preview(playbookId: string, opts?: PlaybookRequestOptions): Promise<PlaybookPreview>;
  apply(playbookId: string, opts?: PlaybookRequestOptions): Promise<PlaybookApplyResult>;
  handleHttpRequest(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    helpers: PlaybooksHttpHelpers,
  ): Promise<boolean>;
  handleHttpRequest(
    req: IncomingMessage,
    res: ServerResponse,
    pathname: string,
    url: URL,
    helpers: PlaybooksHttpHelpers,
  ): Promise<boolean>;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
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

function formatKeyForError(rawKey: string, homeDir: string): string {
  if (
    !SAFE_KEY_DISPLAY_REGEX.test(rawKey) ||
    SENSITIVE_KEY_NAME_REGEX.test(rawKey) ||
    SECRET_KEY_CHECK_REGEX.test(rawKey) ||
    HEX_KEY_CHECK_REGEX.test(rawKey) ||
    UUID_KEY_CHECK_REGEX.test(rawKey) ||
    scrubPlaybookText(rawKey, homeDir) !== rawKey
  ) {
    return "supplied";
  }
  return `'${rawKey}'`;
}

function safeScrubError(err: unknown, homeDir: string, fallback: string): string {
  const raw = err instanceof Error ? err.message : String(err ?? "");
  return scrubPlaybookText(raw, homeDir) || fallback;
}

function decodeStrictQueryComponent(raw: string): { ok: true; value: string } | { ok: false } {
  try {
    return { ok: true, value: decodeURIComponent(raw.replace(/\+/g, " ")) };
  } catch {
    return { ok: false };
  }
}

/**
 * Strictly validates BOTH `url.search` and raw `req.url` against an empty query allowlist.
 * Rejects bare `?`, empty segments, malformed `%` encodings, control chars, duplicate /
 * case-variant keys, prototype keys, host-path/exec/secret keys, and all unknown query params
 * with masked zero-PII `400` errors.
 */
function validateEmptyPlaybookQueryParams(
  url: URL,
  rawReqUrl: string | undefined,
  homeDir: string,
): { ok: true } | { ok: false; error: string } {
  if (url.search.length === 0) {
    if (typeof rawReqUrl === "string" && rawReqUrl.includes("?")) {
      return { ok: false, error: "Empty query string is not allowed on this endpoint." };
    }
    if (url.searchParams.size > 0) {
      return { ok: false, error: "Query parameters are not allowed on this endpoint." };
    }
    return { ok: true };
  }

  const rawQuery = url.search.startsWith("?") ? url.search.slice(1) : url.search;
  if (rawQuery.length === 0) {
    return { ok: false, error: "Empty query string is not allowed on this endpoint." };
  }

  const seenLowerKeys = new Set<string>();
  let firstUnknownKey: string | null = null;

  for (const segment of rawQuery.split("&")) {
    if (segment.length === 0) {
      return { ok: false, error: "Empty query parameter segment is not allowed." };
    }

    const eqIdx = segment.indexOf("=");
    const rawKey = eqIdx >= 0 ? segment.slice(0, eqIdx) : segment;
    const rawVal = eqIdx >= 0 ? segment.slice(eqIdx + 1) : "";

    const decodedKey = decodeStrictQueryComponent(rawKey);
    const decodedVal = decodeStrictQueryComponent(rawVal);
    if (!decodedKey.ok || !decodedVal.ok) {
      return { ok: false, error: "Malformed percent-encoding in query string." };
    }

    const key = decodedKey.value;
    const val = decodedVal.value;
    if (!key.trim()) {
      return { ok: false, error: "Empty query parameter key is not allowed." };
    }
    if (hasControlChar(key) || hasControlChar(val)) {
      return { ok: false, error: "Invalid control character in query string." };
    }

    const lower = key.trim().toLowerCase();
    if (FORBIDDEN_PROTO_KEYS.has(key) || FORBIDDEN_PROTO_KEYS.has(lower)) {
      return {
        ok: false,
        error: `Forbidden prototype query parameter ${formatKeyForError(key, homeDir)}.`,
      };
    }
    if (FORBIDDEN_HOST_PATH_AND_EXEC_KEYS.has(lower)) {
      return {
        ok: false,
        error: `Forbidden query parameter ${formatKeyForError(key, homeDir)} is not allowed.`,
      };
    }
    if (seenLowerKeys.has(lower)) {
      return {
        ok: false,
        error: `Duplicate query parameter ${formatKeyForError(key, homeDir)} is not allowed.`,
      };
    }
    seenLowerKeys.add(lower);

    if (firstUnknownKey === null) {
      firstUnknownKey = key;
    }
  }

  return {
    ok: false,
    error:
      firstUnknownKey !== null
        ? `Unknown query parameter ${formatKeyForError(firstUnknownKey, homeDir)} is not allowed on this endpoint.`
        : "Query parameters are not allowed on this endpoint.",
  };
}

function extractRawPathname(rawReqUrl: string | undefined): string | null {
  if (typeof rawReqUrl !== "string" || !rawReqUrl) return null;
  const qIdx = rawReqUrl.indexOf("?");
  const hIdx = rawReqUrl.indexOf("#");
  let end = rawReqUrl.length;
  if (qIdx >= 0 && qIdx < end) end = qIdx;
  if (hIdx >= 0 && hIdx < end) end = hIdx;
  let rawPath = rawReqUrl.slice(0, end);
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(rawPath)) {
    const schemeEnd = rawPath.indexOf("://");
    const slashAfterHost = rawPath.indexOf("/", schemeEnd + 3);
    rawPath = slashAfterHost >= 0 ? rawPath.slice(slashAfterHost) : "/";
  }
  return rawPath;
}

/**
 * Detects raw dot-segment traversal (`..`, `.`), encoded slashes (`%2f`, `%5c`),
 * or backslashes in raw `req.url` BEFORE Node `new URL()` collapses them.
 */
function hasRawPathTraversal(rawReqUrl: string | undefined): boolean {
  const rawPath = extractRawPathname(rawReqUrl);
  if (!rawPath) return false;
  if (hasControlChar(rawPath) || rawPath.includes("\\")) return true;
  const lower = rawPath.toLowerCase();
  if (lower.includes("%2f") || lower.includes("%5c")) return true;
  for (const seg of rawPath.split("/")) {
    if (seg === "." || seg === "..") return true;
    const segLower = seg.toLowerCase();
    if (segLower === "%2e" || segLower === "%2e%2e" || segLower === ".%2e" || segLower === "%2e.") {
      return true;
    }
  }
  return false;
}

function decodePlaybookIdSegment(rawSegment: string, homeDir: string): PlaybookId {
  if (hasControlChar(rawSegment)) {
    throw new PlaybookError(
      400,
      "Invalid playbook ID: expected a trimmed lowercase identifier without control characters.",
      { code: "playbook_invalid_id" },
    );
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawSegment);
  } catch {
    throw new PlaybookError(400, "Malformed URL-encoded playbook ID.", {
      code: "playbook_invalid_id",
    });
  }
  return assertValidPlaybookId(decoded, homeDir);
}

function parseDeclaredContentLength(req: IncomingMessage): number | null {
  const raw = req.headers?.["content-length"];
  const rawList = Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split(",") : [];
  let maxLen: number | null = null;
  for (const item of rawList) {
    const trimmed = item.trim();
    if (!trimmed) continue;
    const parsed = Number(trimmed);
    const effective =
      Number.isFinite(parsed) && parsed >= 0
        ? parsed
        : /^\d+$/.test(trimmed)
          ? Number.MAX_SAFE_INTEGER
          : null;
    if (effective !== null && (maxLen === null || effective > maxLen)) {
      maxLen = effective;
    }
  }
  return maxLen;
}

function inspectContentTypeHeader(req: IncomingMessage): {
  hasContentType: boolean;
  isJson: boolean;
} {
  const rawContentType = req.headers?.["content-type"];
  const contentType = typeof rawContentType === "string" ? rawContentType.trim().toLowerCase() : "";
  if (!contentType) {
    return { hasContentType: false, isJson: false };
  }
  const mediaType = contentType.split(";")[0]?.trim() ?? "";
  return { hasContentType: true, isJson: mediaType === "application/json" };
}

/**
 * Wraps an async-iterable `IncomingMessage` so byte limits and Content-Type checks are enforced
 * DURING streaming even if an injected `readJsonBody` helper ignores `maxBytes`.
 */
function createBoundedReqView(
  req: IncomingMessage,
  maxBytes: number,
  requireContentTypeOnNonEmptyBody: boolean,
): IncomingMessage {
  const iterFn = (req as unknown as Record<symbol, unknown>)[Symbol.asyncIterator];
  if (typeof iterFn !== "function") {
    return req;
  }
  return new Proxy(req, {
    get(target, prop) {
      if (prop === Symbol.asyncIterator) {
        return async function* boundedChunks() {
          let total = 0;
          for await (const chunk of target) {
            const buf = Buffer.isBuffer(chunk)
              ? chunk
              : typeof chunk === "string"
                ? Buffer.from(chunk, "utf8")
                : Buffer.from(chunk as Uint8Array);
            total += buf.byteLength;
            if (total > maxBytes) {
              throw httpError(413, `Playbook request body exceeds ${maxBytes}-byte limit.`);
            }
            if (requireContentTypeOnNonEmptyBody && buf.byteLength > 0) {
              throw httpError(415, "Content-Type must be application/json.");
            }
            yield chunk;
          }
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

async function readBoundedOptionalJsonBody(
  req: IncomingMessage,
  maxBytes: number,
): Promise<Record<string, unknown>> {
  const declaredLen = parseDeclaredContentLength(req);
  if (declaredLen !== null && declaredLen > maxBytes) {
    throw httpError(413, `Playbook request body exceeds ${maxBytes}-byte limit.`);
  }

  const { hasContentType, isJson } = inspectContentTypeHeader(req);
  if (hasContentType && !isJson) {
    throw httpError(415, "Content-Type must be application/json.");
  }

  const iterFn = (req as unknown as Record<symbol, unknown>)[Symbol.asyncIterator];
  if (typeof iterFn !== "function") {
    return {};
  }

  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk)
      ? chunk
      : typeof chunk === "string"
        ? Buffer.from(chunk, "utf8")
        : Buffer.from(chunk as Uint8Array);
    total += buf.byteLength;
    if (total > maxBytes) {
      throw httpError(413, `Playbook request body exceeds ${maxBytes}-byte limit.`);
    }
    if (!hasContentType && buf.byteLength > 0) {
      throw httpError(415, "Content-Type must be application/json.");
    }
    chunks.push(buf);
  }

  const raw = Buffer.concat(chunks, total).toString("utf8").trim();
  if (!raw) return {};

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw httpError(400, "Invalid JSON body.");
  }
  if (!isPlainObject(parsed)) {
    throw httpError(400, "Request body must be a plain JSON object.");
  }
  return parsed;
}

function assertNoNestedPrototypeKeys(
  value: unknown,
  homeDir: string,
  depth = 0,
  visited = new Set<object>(),
): void {
  if (!value || typeof value !== "object" || depth > 12) return;
  if (visited.has(value)) return;
  visited.add(value);

  if (Array.isArray(value)) {
    const limit = Math.min(value.length, 256);
    for (let i = 0; i < limit; i += 1) {
      assertNoNestedPrototypeKeys(value[i], homeDir, depth + 1, visited);
    }
    return;
  }

  for (const key of Object.getOwnPropertyNames(value)) {
    const lower = key.trim().toLowerCase();
    if (FORBIDDEN_PROTO_KEYS.has(key) || FORBIDDEN_PROTO_KEYS.has(lower)) {
      throw new PlaybookError(
        400,
        `Forbidden prototype key ${formatKeyForError(key, homeDir)} in playbook request body.`,
        { code: "playbook_invalid_input" },
      );
    }
    const next = (value as Record<string, unknown>)[key];
    if (next && typeof next === "object") {
      assertNoNestedPrototypeKeys(next, homeDir, depth + 1, visited);
    }
  }
}

function parsePlaybookActionBody(raw: unknown, homeDir: string): { respectPlanLimits?: boolean } {
  if (!isPlainObject(raw)) {
    throw new PlaybookError(400, "Request body must be a plain JSON object.", {
      code: "playbook_invalid_input",
    });
  }

  for (const key of Object.getOwnPropertyNames(raw)) {
    const lower = key.trim().toLowerCase();
    const keyLabel = formatKeyForError(key, homeDir);
    if (FORBIDDEN_PROTO_KEYS.has(key) || FORBIDDEN_PROTO_KEYS.has(lower)) {
      throw new PlaybookError(
        400,
        `Forbidden prototype key ${keyLabel} in playbook request body.`,
        { code: "playbook_invalid_input" },
      );
    }
    if (FORBIDDEN_HOST_PATH_AND_EXEC_KEYS.has(lower)) {
      throw new PlaybookError(400, `Forbidden field ${keyLabel} in playbook request body.`, {
        code: "playbook_invalid_input",
      });
    }
    if (!ALLOWED_ACTION_BODY_KEYS.has(key)) {
      throw new PlaybookError(
        400,
        `Unknown field ${keyLabel} in playbook request body. Allowed fields: respectPlanLimits.`,
        { code: "playbook_invalid_input" },
      );
    }
  }

  assertNoNestedPrototypeKeys(raw, homeDir);

  if (raw.respectPlanLimits !== undefined && typeof raw.respectPlanLimits !== "boolean") {
    throw new PlaybookError(400, "Field 'respectPlanLimits' must be a boolean.", {
      code: "playbook_invalid_input",
    });
  }

  return raw.respectPlanLimits !== undefined ? { respectPlanLimits: raw.respectPlanLimits } : {};
}

function sendMethodNotAllowed(
  res: ServerResponse,
  helpers: PlaybooksHttpHelpers,
  method: string,
  routeLabel: string,
  allowed: "GET" | "POST",
  homeDir: string,
): void {
  if (typeof res.setHeader === "function") {
    res.setHeader("Allow", allowed);
  }
  const safeMethod = SAFE_HTTP_METHOD_REGEX.test(method) ? `'${method}'` : "supplied";
  helpers.sendJson(
    res,
    405,
    {
      error:
        scrubPlaybookText(
          `Method ${safeMethod} not allowed on '${routeLabel}'. Use ${allowed}.`,
          homeDir,
        ) || `Method not allowed. Use ${allowed}.`,
    },
    {
      ...SAFE_HEADERS,
      allow: allowed,
    },
  );
}

function normalizeHostHeadroom(
  raw: DrillHeadroomSource | undefined,
): DrillHeadroomSignal | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  if ("admitted" in raw && typeof raw.admitted === "boolean") {
    return {
      admitted: raw.admitted,
      reasons: Array.isArray(raw.reasons) ? [...raw.reasons] : [],
      ...(raw.snapshot ? { snapshot: { ...raw.snapshot } } : {}),
    };
  }
  if (
    "evaluation" in raw &&
    raw.evaluation &&
    typeof raw.evaluation === "object" &&
    typeof raw.evaluation.admitted === "boolean"
  ) {
    return {
      admitted: raw.evaluation.admitted,
      reasons: Array.isArray(raw.evaluation.reasons) ? [...raw.evaluation.reasons] : [],
      ...(raw.snapshot ? { snapshot: { ...raw.snapshot } } : {}),
    };
  }
  return undefined;
}

function* safeIterateLedgerEntries(store: HeadraceStore): Generator<SpilloverLedgerEntry> {
  try {
    for (const entry of store.iterateLedgerEntries()) {
      yield entry;
    }
  } catch {
    // Degrade gracefully when ledger is unreadable or missing.
  }
}

function adaptDrillReadinessSummaryToReport(
  summary: DrillReadinessSummary,
  safeNotificationsConfig: SafeNotificationsConfig | undefined,
  atMs: number,
  homeDir: string,
): ResilienceDrillReport {
  const spofs: DrillSpofEntry[] = [];
  if (Array.isArray(summary.topSpofs) && summary.topSpofs.length > 0) {
    summary.topSpofs.forEach((s, idx) => {
      if (!s || typeof s !== "object") return;
      const safeTitle = scrubPlaybookText(String(s.title ?? "Failover SPOF"), homeDir);
      spofs.push({
        id: `summary-spof-${idx + 1}`,
        kind: s.kind,
        severity: s.severity,
        scope: "pool",
        title: safeTitle || "Failover SPOF",
        detail: safeTitle || "Structural failover single point of failure detected in drill.",
        affectedTaskClasses: [],
        affectedAccountIds: [],
        recommendedCommand: "headrace drill",
      });
    });
  } else if (Array.isArray(summary.spofs) && summary.spofs.length > 0) {
    summary.spofs.forEach((title, idx) => {
      if (typeof title !== "string" || !title.trim()) return;
      const safeTitle = scrubPlaybookText(title, homeDir);
      if (!safeTitle) return;
      spofs.push({
        id: `summary-spof-${idx + 1}`,
        kind: "single_provider",
        severity: "high",
        scope: "pool",
        title: safeTitle,
        detail: safeTitle,
        affectedTaskClasses: [],
        affectedAccountIds: [],
        recommendedCommand: "headrace drill",
      });
    });
  }

  const coveragePct =
    typeof summary.notificationCoveragePct === "number" &&
    Number.isFinite(summary.notificationCoveragePct)
      ? Math.max(0, Math.min(100, summary.notificationCoveragePct))
      : typeof summary.alertCoveragePct === "number" && Number.isFinite(summary.alertCoveragePct)
        ? Math.max(0, Math.min(100, summary.alertCoveragePct))
        : summary.alertCoverageOk === true
          ? 100
          : 0;

  const isCovered = coveragePct >= 100 && summary.alertCoverageOk !== false;
  const activeChannels: Array<"macos" | "webhook"> = [];
  if (safeNotificationsConfig?.rules.some((r) => r.enabled && r.channel === "macos")) {
    activeChannels.push("macos");
  }
  if (safeNotificationsConfig?.rules.some((r) => r.enabled && r.channel === "webhook")) {
    activeChannels.push("webhook");
  }

  return {
    schemaVersion: 1,
    executedAt:
      typeof summary.executedAt === "string" ? summary.executedAt : new Date(atMs).toISOString(),
    scenario: summary.scenario ?? "all",
    preset: "balanced",
    weight: "medium",
    trustTier: "private",
    trafficClass: "interactive",
    respectPlanLimits: true,
    overallScore:
      typeof summary.overallScore === "number" && Number.isFinite(summary.overallScore)
        ? summary.overallScore
        : summary.resilienceScore,
    grade: summary.grade,
    scoreBreakdown: {
      survival: summary.scoreBreakdown?.survival ?? 0,
      maxSurvival: 50,
      redundancy: summary.scoreBreakdown?.redundancy ?? 0,
      maxRedundancy: 20,
      spofFreedom: summary.scoreBreakdown?.spofFreedom ?? 0,
      maxSpofFreedom: 15,
      readiness: summary.scoreBreakdown?.readiness ?? 0,
      maxReadiness: 15,
    },
    poolSummary: {
      totalAccounts: 0,
      activeAccounts: 0,
      faultDomainCount: summary.faultDomainCount ?? 0,
      providerCount: summary.providerCount ?? 0,
      providers: [],
      familyCount: 0,
      families: [],
      zdrAccountCount: 0,
      zdrFaultDomainCount: summary.zdrFaultDomainCount ?? 0,
      localAccountCount: 0,
      cloudAccountCount: 0,
      sharedPlanGroups: [],
      respectPlanLimits: true,
      guardrailsEnabled: false,
      headroomAdmitted: null,
    },
    scenarios: [],
    spofs,
    notificationCoverage: {
      configured: safeNotificationsConfig ? safeNotificationsConfig.rules.length > 0 : isCovered,
      enabled: safeNotificationsConfig ? safeNotificationsConfig.enabled : isCovered,
      totalRules: safeNotificationsConfig?.rules.length ?? (isCovered ? 1 : 0),
      enabledRules:
        safeNotificationsConfig?.rules.filter((r) => r.enabled).length ?? (isCovered ? 1 : 0),
      activeChannels,
      quietHoursSuppressCritical: Boolean(
        safeNotificationsConfig?.quietHoursUtc?.enabled &&
          safeNotificationsConfig.quietHoursUtc.bypassCritical === false,
      ),
      coveredCriticalEvents: isCovered ? [...CRITICAL_FAILOVER_EVENTS] : [],
      missingCriticalEvents: isCovered ? [] : [...CRITICAL_FAILOVER_EVENTS],
      hasProactiveWarningCoverage: isCovered,
      coveragePct,
      readinessPoints: isCovered ? 8 : 0,
      maxReadinessPoints: 8,
    },
    recommendedCommands: Array.isArray(summary.recommendedCommands)
      ? [...summary.recommendedCommands]
      : ["headrace drill"],
    advisories: [],
  };
}

/**
 * Operational Playbooks Gateway Service backing:
 * - `GET /api/playbooks` (standard auth, strictly read-only, empty query allowlist)
 * - `POST /api/playbooks/:id/preview` (standard auth, strictly read-only, `<= 16 KiB` body)
 * - `POST /api/playbooks/:id/apply` (PRE-PARSE admin auth `403`, static `404`, `409` on
 *   manual/advisory/satisfied with zero disk writes, monotonic safe config apply + callback + audit)
 * - Any other `/api/playbooks/*` subpath -> static scrubbed `404` + `SAFE_HEADERS`
 */
export function createPlaybooksService(deps: PlaybooksServiceDeps): PlaybooksService {
  const nowFn = deps.nowMs ?? (() => Date.now());
  const homeDir = deps.homeDir ?? deps.store.homeDir ?? os.homedir();

  // Serialize in-process apply executions so concurrent requests don't race on read-check-write.
  let applyTail: Promise<void> = Promise.resolve();
  const runSerializedApply = async <T>(fn: () => Promise<T>): Promise<T> => {
    const prev = applyTail;
    let release!: () => void;
    applyTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  };

  const emitScrubbedAudit = async (result: PlaybookApplyResult): Promise<void> => {
    const changedFields = result.changes.map((c) => c.field);
    const entry: AuditEntry = {
      timestamp: result.appliedAt,
      kind: "autopilot",
      summary:
        scrubPlaybookText(
          `Playbook '${result.playbookId}' applied monotonic ${result.target} update (${result.changes.length} change${result.changes.length === 1 ? "" : "s"}): ${result.summary}`,
          homeDir,
        ) || `Playbook '${result.playbookId}' applied ${result.target} update.`,
      payload: {
        action: "playbook_apply",
        playbookId: result.playbookId,
        target: result.target,
        changeCount: result.changes.length,
        changedFields,
      },
    };
    try {
      if (deps.appendAudit) {
        await deps.appendAudit(entry);
      } else {
        deps.store.appendAudit(entry);
      }
    } catch {
      // Best-effort audit write must never mask an already-committed config mutation.
    }
  };

  const readSafeNotificationsConfig = async (
    atMs: number,
  ): Promise<SafeNotificationsConfig | undefined> => {
    let safeConfig: SafeNotificationsConfig | undefined;
    try {
      if (deps.getSafeNotificationsConfig) {
        const raw = deps.getSafeNotificationsConfig();
        if (raw) safeConfig = projectSafeNotificationsConfig(raw, homeDir);
      } else if (deps.getNotificationsConfig) {
        const raw = deps.getNotificationsConfig();
        if (raw) safeConfig = projectSafeNotificationsConfig(raw, homeDir);
      } else {
        const raw = loadNotificationsConfig(deps.store, homeDir);
        safeConfig = projectSafeNotificationsConfig(raw, homeDir);
      }
    } catch {
      safeConfig = undefined;
    }

    if (deps.getNotificationsSummary) {
      try {
        const summary = await deps.getNotificationsSummary(atMs);
        if (!safeConfig && summary) {
          safeConfig = {
            ...createDefaultNotificationsConfig(),
            enabled: Boolean(summary.enabled),
          };
        }
      } catch {
        // Degrade gracefully.
      }
    }

    return safeConfig;
  };

  const collectEvaluationInput = async (
    opts?: PlaybookRequestOptions,
  ): Promise<PlaybookEvaluationInput> => {
    const atMs =
      typeof opts?.nowMs === "number" && Number.isFinite(opts.nowMs) ? opts.nowMs : nowFn();
    const respectPlanLimits = opts?.respectPlanLimits ?? deps.respectPlanLimits;

    // 1. Live pool snapshot (shallow copy — never mutate live pool).
    let accounts: AccountRecord[] = [];
    try {
      accounts = [...deps.getAccounts()];
    } catch {
      accounts = [];
    }

    // 2. Trajectories.
    let trajectories: Readonly<Record<string, AccountTrajectoryForecast>> | undefined;
    if (deps.getTrajectories) {
      try {
        trajectories = deps.getTrajectories(accounts, atMs);
      } catch {
        trajectories = undefined;
      }
    }

    // 3. Read-only local telemetry (NEVER forceRefresh: true).
    let telemetry: LocalTelemetrySnapshot | undefined;
    if (deps.getLocalTelemetry) {
      try {
        telemetry = await deps.getLocalTelemetry(atMs, {
          windowHours: 24,
          forceRefresh: false,
        });
      } catch {
        telemetry = undefined;
      }
    }

    // 4. Runway report.
    let runway: PoolRunwayReport | undefined;
    try {
      if (deps.getRunway) {
        runway = await deps.getRunway(atMs);
      } else if (accounts.length > 0 || telemetry) {
        runway = computePoolRunwayReport({
          accounts,
          telemetry,
          trajectories: trajectories ? { ...trajectories } : undefined,
          nowMs: atMs,
        });
      }
    } catch {
      runway = undefined;
    }

    // 5. Forecast report (or history + cost overrides fallback).
    let forecast: ForecastReport | undefined;
    let historyPoints: TelemetryHistoryPoint[] | undefined;
    let costOverrides: SubscriptionCostOverrideConfig | undefined;
    try {
      if (deps.getForecast) {
        forecast = await deps.getForecast(atMs);
      } else if (deps.forecastService) {
        forecast = await deps.forecastService.getForecast({ nowMs: atMs });
      }
    } catch {
      forecast = undefined;
    }
    if (!forecast) {
      try {
        historyPoints = readTelemetryHistoryPoints(deps.store, {
          days: 30,
          nowMs: atMs,
        }).points;
      } catch {
        historyPoints = undefined;
      }
      try {
        costOverrides = loadSubscriptionCostOverrides(deps.store);
      } catch {
        costOverrides = undefined;
      }
    }

    // 6. Guardrails config.
    let guardrailsConfig: GuardrailsConfig | undefined;
    try {
      if (deps.getGuardrailsConfig) {
        guardrailsConfig = deps.getGuardrailsConfig();
      } else if (deps.guardrailsService) {
        guardrailsConfig = deps.guardrailsService.getConfig();
      } else {
        guardrailsConfig = loadGuardrailsConfig(deps.store);
      }
    } catch {
      guardrailsConfig = undefined;
    }

    // 7. Strictly projected safe notifications config (+ optional summary fallback).
    const notificationsConfig = await readSafeNotificationsConfig(atMs);

    // 8. Host headroom signal.
    let headroom: DrillHeadroomSignal | undefined;
    if (deps.getHostHeadroom) {
      try {
        headroom = normalizeHostHeadroom(deps.getHostHeadroom(atMs));
      } catch {
        headroom = undefined;
      }
    }

    // 9. Failover resilience drill report (or adapted readiness summary).
    let drill: ResilienceDrillReport | undefined;
    try {
      if (deps.getDrillReport) {
        drill = await deps.getDrillReport(atMs);
      } else if (deps.drillService) {
        drill = deps.drillService.runDrill(
          {
            scenario: "all",
            ...(respectPlanLimits !== undefined ? { respectPlanLimits } : {}),
          },
          atMs,
        );
      } else if (deps.getDrillReadinessSummary) {
        const summary = await deps.getDrillReadinessSummary(atMs);
        if (summary) {
          drill = adaptDrillReadinessSummaryToReport(summary, notificationsConfig, atMs, homeDir);
        }
      }
    } catch {
      drill = undefined;
    }

    // 10. Efficiency report (strictly read-only: NEVER refresh: true).
    let efficiency: EfficiencyReport | undefined;
    let stickySnapshot: StickyRoutingWindowStats | undefined;
    let auditEntries: AuditEntry[] | undefined;
    let ledgerEntries: Iterable<SpilloverLedgerEntry> | undefined;
    try {
      if (deps.getEfficiencyReport) {
        efficiency = await deps.getEfficiencyReport(atMs);
      } else if (deps.efficiencyService) {
        efficiency = await deps.efficiencyService.getEfficiencyReport({
          hours: DEFAULT_EFFICIENCY_HOURS,
          refresh: false,
          nowMs: atMs,
        });
      }
    } catch {
      efficiency = undefined;
    }
    if (!efficiency) {
      if (deps.getStickyRoutingSnapshot) {
        try {
          stickySnapshot = deps.getStickyRoutingSnapshot();
        } catch {
          stickySnapshot = undefined;
        }
      }
      if (telemetry || stickySnapshot) {
        try {
          auditEntries = deps.store.readRecentAudit(500);
        } catch {
          auditEntries = undefined;
        }
        ledgerEntries = safeIterateLedgerEntries(deps.store);
      }
    }

    // 11. Auth health report (strictly read-only: NEVER refresh: true).
    let authHealth: AuthHealthSupervisorReport | undefined;
    let diagnostics: readonly AccountAuthDiagnostics[] | undefined;
    try {
      if (deps.getAuthHealthReport) {
        authHealth = await deps.getAuthHealthReport(atMs);
      } else if (deps.authHealthService) {
        authHealth = await deps.authHealthService.getHealthPayload({
          refresh: false,
          nowMs: atMs,
        });
      } else if (deps.getDiagnostics) {
        diagnostics = await deps.getDiagnostics(atMs);
      }
    } catch {
      authHealth = undefined;
      diagnostics = undefined;
    }

    return {
      accounts,
      ...(trajectories ? { trajectories } : {}),
      ...(telemetry ? { telemetry } : {}),
      ...(runway ? { runway } : {}),
      ...(forecast ? { forecast } : {}),
      ...(historyPoints ? { historyPoints } : {}),
      ...(costOverrides ? { costOverrides } : {}),
      ...(guardrailsConfig ? { guardrailsConfig } : {}),
      ...(notificationsConfig ? { notificationsConfig } : {}),
      ...(drill ? { drill } : {}),
      ...(efficiency ? { efficiency } : {}),
      ...(stickySnapshot ? { stickySnapshot } : {}),
      ...(auditEntries ? { auditEntries } : {}),
      ...(ledgerEntries ? { ledgerEntries } : {}),
      ...(authHealth ? { authHealth } : {}),
      ...(diagnostics ? { diagnostics } : {}),
      ...(headroom ? { headroom } : {}),
      ...(respectPlanLimits !== undefined ? { respectPlanLimits } : {}),
      nowMs: atMs,
      homeDir,
    };
  };

  const getOverview = async (opts?: PlaybookRequestOptions): Promise<PlaybooksOverview> => {
    const input = await collectEvaluationInput(opts);
    return projectSafePlaybookOverview(evaluatePlaybooks(input), homeDir);
  };

  const preview = async (
    playbookId: string,
    opts?: PlaybookRequestOptions,
  ): Promise<PlaybookPreview> => {
    const validId = assertValidPlaybookId(playbookId, homeDir);
    const input = await collectEvaluationInput(opts);
    return projectSafePlaybookPreview(previewPlaybook(validId, input), homeDir);
  };

  const apply = async (
    playbookId: string,
    opts?: PlaybookRequestOptions,
  ): Promise<PlaybookApplyResult> => {
    const validId = assertValidPlaybookId(playbookId, homeDir);
    return runSerializedApply(async () => {
      const input = await collectEvaluationInput(opts);
      const rawResult = await applyPlaybook(validId, input, deps.store);
      const safeResult = projectSafePlaybookApplyResult(rawResult, homeDir);
      if (deps.onConfigMutated) {
        try {
          await deps.onConfigMutated(safeResult.target);
        } catch {
          // Cache reload failure must never turn a committed config write into an HTTP 500.
        }
      }
      await emitScrubbedAudit(safeResult);
      return safeResult;
    });
  };

  const requirePoolAdminAuthorized = (
    req: IncomingMessage,
    res: ServerResponse,
    helpers: PlaybooksHttpHelpers,
  ): boolean => {
    const authFn = helpers.assertPoolAdminAuthorized ?? helpers.assertAdminAuthorized;
    if (typeof authFn !== "function") {
      helpers.sendJson(res, 403, { error: "Admin authorization required." }, SAFE_HEADERS);
      return false;
    }
    try {
      const result: unknown = authFn(req, res);
      if (result === false) {
        if (!res.headersSent && !res.writableEnded) {
          helpers.sendJson(res, 403, { error: "Admin authorization required." }, SAFE_HEADERS);
        }
        return false;
      }
      if (res.headersSent || res.writableEnded) {
        return false;
      }
      return true;
    } catch (err) {
      if (!res.headersSent && !res.writableEnded) {
        const rawStatus = (err as { statusCode?: unknown })?.statusCode;
        const status =
          typeof rawStatus === "number" && rawStatus >= 400 && rawStatus < 600 ? rawStatus : 403;
        const msg =
          status < 500
            ? safeScrubError(err, homeDir, "Admin authorization required.")
            : "Internal server error.";
        helpers.sendJson(res, status, { error: msg }, SAFE_HEADERS);
      }
      return false;
    }
  };

  const readAndValidateActionBody = async (
    req: IncomingMessage,
    res: ServerResponse,
    helpers: PlaybooksHttpHelpers,
  ): Promise<{ respectPlanLimits?: boolean } | null> => {
    const declaredLen = parseDeclaredContentLength(req);
    if (declaredLen !== null && declaredLen > MAX_PLAYBOOK_BODY_BYTES) {
      helpers.sendJson(
        res,
        413,
        { error: `Playbook request body exceeds ${MAX_PLAYBOOK_BODY_BYTES}-byte limit.` },
        SAFE_HEADERS,
      );
      return null;
    }

    const { hasContentType, isJson } = inspectContentTypeHeader(req);
    if (hasContentType && !isJson) {
      helpers.sendJson(res, 415, { error: "Content-Type must be application/json." }, SAFE_HEADERS);
      return null;
    }

    const helperReader = helpers.readOptionalJsonBody ?? helpers.readJsonBody;
    let rawBody: unknown;
    try {
      if (helperReader) {
        rawBody = await helperReader(
          createBoundedReqView(req, MAX_PLAYBOOK_BODY_BYTES, !hasContentType),
          MAX_PLAYBOOK_BODY_BYTES,
        );
      } else {
        rawBody = await readBoundedOptionalJsonBody(req, MAX_PLAYBOOK_BODY_BYTES);
      }
    } catch (err) {
      const rawStatus = (err as { statusCode?: unknown })?.statusCode;
      const status =
        typeof rawStatus === "number" && rawStatus >= 400 && rawStatus < 600 ? rawStatus : 400;
      const isSyntaxErr =
        err instanceof SyntaxError ||
        (err instanceof Error && /json/i.test(err.message) && status === 400);
      const msg = isSyntaxErr
        ? "Invalid JSON body."
        : status < 500
          ? safeScrubError(err, homeDir, "Invalid JSON body.")
          : "Internal server error.";
      helpers.sendJson(res, status, { error: msg }, SAFE_HEADERS);
      return null;
    }

    if (rawBody === undefined) {
      rawBody = {};
    }

    if (!isPlainObject(rawBody)) {
      helpers.sendJson(
        res,
        400,
        { error: "Request body must be a plain JSON object." },
        SAFE_HEADERS,
      );
      return null;
    }

    // Defense-in-depth byte cap even if a caller's readJsonBody ignores maxBytes.
    try {
      const serializedBytes = Buffer.byteLength(JSON.stringify(rawBody), "utf8");
      if (serializedBytes > MAX_PLAYBOOK_BODY_BYTES) {
        helpers.sendJson(
          res,
          413,
          { error: `Playbook request body exceeds ${MAX_PLAYBOOK_BODY_BYTES}-byte limit.` },
          SAFE_HEADERS,
        );
        return null;
      }
    } catch {
      helpers.sendJson(res, 400, { error: "Invalid JSON body." }, SAFE_HEADERS);
      return null;
    }

    try {
      return parsePlaybookActionBody(rawBody, homeDir);
    } catch (err) {
      if (err instanceof PlaybookError) {
        helpers.sendJson(
          res,
          err.statusCode,
          { error: safeScrubError(err, homeDir, "Invalid playbook request body.") },
          SAFE_HEADERS,
        );
        return null;
      }
      helpers.sendJson(res, 500, { error: "Internal server error." }, SAFE_HEADERS);
      return null;
    }
  };

  async function handleHttpRequest(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    helpers: PlaybooksHttpHelpers,
  ): Promise<boolean>;
  async function handleHttpRequest(
    req: IncomingMessage,
    res: ServerResponse,
    pathname: string,
    url: URL,
    helpers: PlaybooksHttpHelpers,
  ): Promise<boolean>;
  async function handleHttpRequest(
    req: IncomingMessage,
    res: ServerResponse,
    urlOrPathname: URL | string,
    helpersOrUrl: PlaybooksHttpHelpers | URL,
    maybeHelpers?: PlaybooksHttpHelpers,
  ): Promise<boolean> {
    const url = typeof urlOrPathname === "string" ? (helpersOrUrl as URL) : urlOrPathname;
    const pathname = typeof urlOrPathname === "string" ? urlOrPathname : url.pathname;
    const helpers =
      typeof urlOrPathname === "string"
        ? (maybeHelpers as PlaybooksHttpHelpers)
        : (helpersOrUrl as PlaybooksHttpHelpers);

    const isBaseRoute = pathname === PLAYBOOKS_BASE_PATH;
    const isSubpath = pathname.startsWith(PLAYBOOKS_PREFIX);
    const rawPath = extractRawPathname(req.url);
    const rawTargetsPlaybooks =
      rawPath !== null && (rawPath === PLAYBOOKS_BASE_PATH || rawPath.startsWith(PLAYBOOKS_PREFIX));
    const hasTraversal = hasRawPathTraversal(req.url);

    if (!isBaseRoute && !isSubpath) {
      // Catch WHATWG URL dot-segment collapse (e.g. `/api/playbooks/%2e%2e/preview` -> `/api/preview`)
      if (rawTargetsPlaybooks && hasTraversal) {
        const rawMethod = (req.method ?? "GET").toUpperCase();
        if (rawMethod === "POST" && rawPath.endsWith("/apply")) {
          if (!requirePoolAdminAuthorized(req, res, helpers)) {
            return true;
          }
        }
        helpers.sendJson(res, 400, { error: "Invalid playbook path." }, SAFE_HEADERS);
        return true;
      }
      return false;
    }

    const method = (req.method ?? "GET").toUpperCase();

    // Catch internal raw path traversal BEFORE segment parsing (e.g. `/api/playbooks/mitigate_burn_fast/../apply`
    // or `/api/playbooks/a/b/../c/apply`), preserving pre-parse admin auth (403) on any `/apply` variant.
    if (hasTraversal) {
      const targetsApply = pathname.endsWith("/apply") || Boolean(rawPath?.endsWith("/apply"));
      if (method === "POST" && targetsApply) {
        if (!requirePoolAdminAuthorized(req, res, helpers)) {
          return true;
        }
      }
      helpers.sendJson(res, 400, { error: "Invalid playbook path." }, SAFE_HEADERS);
      return true;
    }

    // 1. GET /api/playbooks (read-only live overview)
    if (isBaseRoute) {
      if (method !== "GET") {
        sendMethodNotAllowed(res, helpers, method, PLAYBOOKS_BASE_PATH, "GET", homeDir);
        return true;
      }

      if (hasRawPathTraversal(req.url)) {
        helpers.sendJson(res, 400, { error: "Invalid playbook path." }, SAFE_HEADERS);
        return true;
      }

      const qp = validateEmptyPlaybookQueryParams(url, req.url, homeDir);
      if (!qp.ok) {
        helpers.sendJson(
          res,
          400,
          { error: scrubPlaybookText(qp.error, homeDir) || "Invalid query parameters." },
          SAFE_HEADERS,
        );
        return true;
      }

      try {
        const overview = await getOverview();
        helpers.sendJson(res, 200, overview, SAFE_HEADERS);
      } catch (err) {
        if (err instanceof PlaybookError) {
          helpers.sendJson(
            res,
            err.statusCode,
            {
              error:
                err.statusCode === 404
                  ? "Playbook not found."
                  : safeScrubError(err, homeDir, "Invalid playbook request."),
            },
            SAFE_HEADERS,
          );
          return true;
        }
        helpers.sendJson(res, 500, { error: "Internal server error." }, SAFE_HEADERS);
      }
      return true;
    }

    // 2. Subpath routing: ONLY `/api/playbooks/:id/preview` and `/api/playbooks/:id/apply`.
    const tail = pathname.slice(PLAYBOOKS_PREFIX.length);
    const segments = tail.split("/");
    const rawIdSegment = segments[0];
    const actionSegment = segments[1];
    const isPreviewRoute =
      segments.length === 2 && Boolean(rawIdSegment) && actionSegment === "preview";
    const isApplyRoute =
      segments.length === 2 && Boolean(rawIdSegment) && actionSegment === "apply";

    if ((!isPreviewRoute && !isApplyRoute) || !rawIdSegment) {
      helpers.sendJson(res, 404, { error: "Playbook endpoint not found." }, SAFE_HEADERS);
      return true;
    }

    const routeLabel = isApplyRoute ? "/api/playbooks/:id/apply" : "/api/playbooks/:id/preview";
    if (method !== "POST") {
      sendMethodNotAllowed(res, helpers, method, routeLabel, "POST", homeDir);
      return true;
    }

    // 3. POST /api/playbooks/:id/apply MUST enforce PRE-PARSE admin authorization BEFORE
    // reading body, validating query/ID, touching disk, or evaluating playbook state!
    if (isApplyRoute) {
      if (!requirePoolAdminAuthorized(req, res, helpers)) {
        return true;
      }
    }

    if (hasRawPathTraversal(req.url)) {
      helpers.sendJson(res, 400, { error: "Invalid playbook path." }, SAFE_HEADERS);
      return true;
    }

    const qp = validateEmptyPlaybookQueryParams(url, req.url, homeDir);
    if (!qp.ok) {
      helpers.sendJson(
        res,
        400,
        { error: scrubPlaybookText(qp.error, homeDir) || "Invalid query parameters." },
        SAFE_HEADERS,
      );
      return true;
    }

    let validId: PlaybookId;
    try {
      validId = decodePlaybookIdSegment(rawIdSegment, homeDir);
    } catch (err) {
      if (err instanceof PlaybookError) {
        if (err.statusCode === 404) {
          helpers.sendJson(res, 404, { error: "Playbook not found." }, SAFE_HEADERS);
          return true;
        }
        helpers.sendJson(
          res,
          400,
          { error: safeScrubError(err, homeDir, "Invalid playbook ID.") },
          SAFE_HEADERS,
        );
        return true;
      }
      helpers.sendJson(res, 400, { error: "Invalid playbook ID." }, SAFE_HEADERS);
      return true;
    }

    const bodyOpts = await readAndValidateActionBody(req, res, helpers);
    if (!bodyOpts) {
      return true;
    }

    if (isPreviewRoute) {
      try {
        const result = await preview(validId, bodyOpts);
        helpers.sendJson(res, 200, result, SAFE_HEADERS);
      } catch (err) {
        if (err instanceof PlaybookError) {
          if (err.statusCode === 404) {
            helpers.sendJson(res, 404, { error: "Playbook not found." }, SAFE_HEADERS);
            return true;
          }
          helpers.sendJson(
            res,
            err.statusCode,
            { error: safeScrubError(err, homeDir, "Invalid playbook preview request.") },
            SAFE_HEADERS,
          );
          return true;
        }
        helpers.sendJson(res, 500, { error: "Internal server error." }, SAFE_HEADERS);
      }
      return true;
    }

    // POST /api/playbooks/:id/apply
    try {
      const result = await apply(validId, bodyOpts);
      helpers.sendJson(res, 200, result, SAFE_HEADERS);
    } catch (err) {
      if (err instanceof PlaybookError) {
        if (err.statusCode === 404) {
          helpers.sendJson(res, 404, { error: "Playbook not found." }, SAFE_HEADERS);
          return true;
        }
        if (err.statusCode === 409) {
          helpers.sendJson(
            res,
            409,
            {
              error: safeScrubError(
                err,
                homeDir,
                "Playbook cannot be auto-applied in the current state.",
              ),
              code: err.code,
              ...(err.playbookId ? { playbookId: err.playbookId } : {}),
              ...(err.conflictReason ? { conflictReason: err.conflictReason } : {}),
            },
            SAFE_HEADERS,
          );
          return true;
        }
        helpers.sendJson(
          res,
          err.statusCode,
          { error: safeScrubError(err, homeDir, "Invalid playbook apply request.") },
          SAFE_HEADERS,
        );
        return true;
      }
      helpers.sendJson(res, 500, { error: "Internal server error." }, SAFE_HEADERS);
    }
    return true;
  }

  return {
    listDefinitions: () => listPlaybookDefinitions(),
    getOverview,
    preview,
    apply,
    handleHttpRequest,
  };
}

export { PLAYBOOK_IDS };
