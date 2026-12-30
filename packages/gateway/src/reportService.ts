import type { IncomingMessage, ServerResponse } from "node:http";
import os from "node:os";
import {
  type AccountRecord,
  type AlertsSummary,
  type AuditEntry,
  type AuthHealthSupervisorReport,
  type CalibrationReport,
  DEFAULT_EFFICIENCY_HOURS,
  DEFAULT_REPORT_DAYS,
  type EfficiencyReport,
  type ExecutiveReport,
  type ExecutiveReportDrillSummary,
  type ForecastReport,
  type GuardrailEvaluationResult,
  type GuardrailsConfig,
  type HeadraceStore,
  type LocalTelemetrySnapshot,
  MAX_REPORT_DAYS,
  MIN_REPORT_DAYS,
  type ModelSpec,
  type NotificationsSummary,
  type PoolRunwayReport,
  type QuotaAlertRecord,
  type RepoUsageBreakdown,
  type ReportFormat,
  ReportValidationError,
  type ScheduledTaskRecord,
  type SpilloverLedgerEntry,
  type StickyRoutingWindowStats,
  type SubscriptionCostOverrideConfig,
  type TelemetryHistoryPoint,
  type TelemetryHistoryReport,
  buildAuthHealthReport,
  buildExecutiveReport,
  computeCurrentSpendFromStore,
  computeEfficiencyReport,
  computeForecastReport,
  computeNotificationsSummary,
  computePoolRunwayReport,
  computeStoreCalibration,
  computeSubscriptionRoiAnalytics,
  evaluateGuardrails,
  formatExecutiveReportMarkdown,
  listSchedules,
  loadAlertStateFromStore,
  loadGuardrailsConfig,
  loadNotificationsConfig,
  loadNotificationsState,
  loadSubscriptionCostOverrides,
  parseReportDays,
  projectSafeExecutiveReport,
  projectSafeNotificationsConfig,
  readTelemetryHistoryPoints,
  scrubReportText,
  summarizeAlertState,
} from "@headrace/core";
import type { AlertService } from "./alertService.js";
import type { AuthHealthService } from "./authHealthService.js";
import type { CalibrationService } from "./calibrationService.js";
import type { EfficiencyService } from "./efficiencyService.js";
import type { ForecastService } from "./forecastService.js";
import type { GuardrailsService } from "./guardrailsService.js";
import type { HistoryService } from "./historyService.js";

const REPORT_ROUTE_PATH = "/api/report";
const REPORT_ROUTE_PREFIX = "/api/report/";

const ALLOWED_QUERY_PARAMS = new Set(["days", "format"]);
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
  "outpath",
  "scanroots",
  "vaultdir",
  "file",
  "filepath",
]);
const FORBIDDEN_EXEC_KEYS = new Set([
  "command",
  "shell",
  "script",
  "exec",
  "args",
  "env",
  "hook",
  "hooks",
]);

const SAFE_KEY_DISPLAY_REGEX = /^[a-zA-Z0-9_.-]{1,40}$/;
const SENSITIVE_KEY_NAME_REGEX =
  /(?:token|secret|password|passwd|apikey|api_key|authorization|bearer|cookie|credential|private_key|webhook)/i;
const SECRET_KEY_CHECK_REGEX =
  /(?:(?<![A-Za-z0-9])(?:hr_|sk-|sk_|rk_|pk_|gh[pousr]_|hf_|acct_|account_|org_|cus_|usr_|user_|sub_|proj_|sess_|workspace_)|hrgw_|github_pat_|glpat-|AIza|AKIA|ASIA|xox[baprs]-|ya29\.|xai-|gsk_|eyJ)/i;
const HEX_KEY_CHECK_REGEX = /[0-9a-f]{32,}/i;
const UUID_KEY_CHECK_REGEX =
  /(?<![A-Za-z0-9])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![A-Za-z0-9])/i;

const SAFE_HEADERS: Record<string, string> = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
};

export interface ReportServiceDeps {
  store: HeadraceStore;
  getAccounts: () => readonly AccountRecord[];
  /** Read-only local telemetry provider; ALWAYS invoked with `forceRefresh: false`. */
  getLocalTelemetry?: (
    atMs: number,
    opts?: { forceRefresh?: boolean; windowHours?: number },
  ) => Promise<LocalTelemetrySnapshot>;
  /** Optional ForecastService backing subscriptions & burn-rate forecasts. */
  forecastService?: Pick<ForecastService, "getForecast">;
  /** Optional HistoryService backing telemetry history & ROI analytics. */
  historyService?: Pick<HistoryService, "getHistoryReport">;
  /** Optional EfficiencyService backing prompt-cache efficiency; ALWAYS called with `refresh: false`. */
  efficiencyService?: Pick<EfficiencyService, "getEfficiencyReport">;
  /** Optional CalibrationService backing empirical model calibration. */
  calibrationService?: Pick<CalibrationService, "getCalibration">;
  /** Optional AuthHealthService backing auth health; ALWAYS called with `refresh: false`. */
  authHealthService?: Pick<AuthHealthService, "getHealthPayload">;
  /** Optional GuardrailsService backing guardrails config & evaluation. */
  guardrailsService?: Pick<GuardrailsService, "getConfig" | "getCurrentSpend" | "evaluate">;
  /** Optional AlertService backing active alerts summary. */
  alertService?: Pick<AlertService, "listAlerts">;
  /** Optional explicit per-repo spend collector (otherwise derived from read-only local telemetry). */
  getRepoUsage?: (
    days: number,
    atMs: number,
  ) =>
    | Promise<readonly RepoUsageBreakdown[] | undefined>
    | readonly RepoUsageBreakdown[]
    | undefined;
  /** Optional explicit schedules collector (otherwise read-only `listSchedules(store, homeDir)`). */
  getSchedules?: (
    atMs: number,
  ) =>
    | Promise<readonly ScheduledTaskRecord[] | undefined>
    | readonly ScheduledTaskRecord[]
    | undefined;
  /** Optional explicit notifications summary collector (counts only — never raw webhook URLs). */
  getNotificationsSummary?: (
    atMs: number,
  ) => Promise<NotificationsSummary | undefined> | NotificationsSummary | undefined;
  /** Whether legacy env notification hooks (`HEADRACE_NOTIFY_MACOS` / `HEADRACE_ALERT_WEBHOOK_URL`) are active. */
  legacyEnvNotificationsActive?: boolean;
  /** Optional structural failover chaos drill summary hook (Pillar 2 integration). */
  getDrillSummary?: (
    atMs: number,
  ) => Promise<ExecutiveReportDrillSummary | undefined> | ExecutiveReportDrillSummary | undefined;
  /** Optional sticky routing snapshot provider (used only when `efficiencyService` is omitted). */
  getStickyRoutingSnapshot?: () => StickyRoutingWindowStats;
  /** Optional host home directory for zero-PII/path scrubbing (defaults to `os.homedir()`). */
  homeDir?: string;
  /** Optional Headrace version override (defaults to `@headrace/core` `HEADRACE_VERSION`). */
  headraceVersion?: string;
  /** Optional deterministic clock provider. */
  nowMs?: () => number;
}

export interface ReportHttpHelpers {
  sendJson: (
    res: ServerResponse,
    statusCode: number,
    body: unknown,
    extraHeaders?: Record<string, string>,
  ) => void;
}

export interface ReportService {
  buildReport(days?: number, nowMs?: number): Promise<ExecutiveReport>;
  buildReport(opts: { days?: number; nowMs?: number }): Promise<ExecutiveReport>;
  handleHttpRequest(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    helpers?: ReportHttpHelpers,
  ): Promise<boolean>;
  handleHttpRequest(
    req: IncomingMessage,
    res: ServerResponse,
    pathname: string,
    url: URL,
    helpers?: ReportHttpHelpers,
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

function formatKeyForError(rawKey: string, homeDir: string): string {
  if (
    !SAFE_KEY_DISPLAY_REGEX.test(rawKey) ||
    SENSITIVE_KEY_NAME_REGEX.test(rawKey) ||
    SECRET_KEY_CHECK_REGEX.test(rawKey) ||
    HEX_KEY_CHECK_REGEX.test(rawKey) ||
    UUID_KEY_CHECK_REGEX.test(rawKey) ||
    scrubReportText(rawKey, homeDir) !== rawKey
  ) {
    return "supplied";
  }
  return `'${rawKey}'`;
}

function decodeStrictQueryComponent(raw: string): { ok: true; value: string } | { ok: false } {
  try {
    return { ok: true, value: decodeURIComponent(raw.replace(/\+/g, " ")) };
  } catch {
    return { ok: false };
  }
}

/**
 * Strictly validates BOTH `url.search` and raw `req.url` against the `/api/report`
 * allowlist (`days`, `format`). Rejects bare `?`, empty segments, malformed `%`,
 * control characters, duplicate/case-variant keys, prototype/host-path/exec/unknown keys,
 * out-of-range `days`, and non-strict `format` with masked zero-PII `400` errors.
 */
function parseReportQuery(
  url: URL,
  rawReqUrl: string | undefined,
  homeDir: string,
): { ok: true; days: number; format: ReportFormat } | { ok: false; error: string } {
  const values = new Map<string, string>();
  const seenLowerKeys = new Set<string>();

  if (url.search.length === 0) {
    if (typeof rawReqUrl === "string" && rawReqUrl.includes("?")) {
      return { ok: false, error: "Empty query string is not allowed on this endpoint." };
    }
    if (url.searchParams.size > 0) {
      return { ok: false, error: "Unexpected query parameters on this endpoint." };
    }
    return { ok: true, days: DEFAULT_REPORT_DAYS, format: "json" };
  }

  const rawQuery = url.search.startsWith("?") ? url.search.slice(1) : url.search;
  if (rawQuery.length === 0) {
    return { ok: false, error: "Empty query string is not allowed on this endpoint." };
  }

  const segments = rawQuery.split("&");
  for (const segment of segments) {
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
    if (hasControlChar(key) || hasControlChar(val)) {
      return { ok: false, error: "Control characters are not allowed in query parameters." };
    }

    const lowerKey = key.trim().toLowerCase();
    if (!key.trim()) {
      return { ok: false, error: "Empty query parameter key is not allowed." };
    }
    if (FORBIDDEN_PROTO_KEYS.has(key) || FORBIDDEN_PROTO_KEYS.has(lowerKey)) {
      return {
        ok: false,
        error: `Forbidden prototype query parameter ${formatKeyForError(key, homeDir)}.`,
      };
    }
    if (FORBIDDEN_HOST_PATH_KEYS.has(lowerKey)) {
      return {
        ok: false,
        error: `Forbidden host-path query parameter ${formatKeyForError(key, homeDir)} is not allowed.`,
      };
    }
    if (FORBIDDEN_EXEC_KEYS.has(lowerKey)) {
      return {
        ok: false,
        error: `Forbidden query parameter ${formatKeyForError(key, homeDir)} is not allowed.`,
      };
    }
    if (seenLowerKeys.has(lowerKey)) {
      return {
        ok: false,
        error: `Duplicate query parameter ${formatKeyForError(key, homeDir)} is not allowed.`,
      };
    }
    seenLowerKeys.add(lowerKey);

    if (!ALLOWED_QUERY_PARAMS.has(key)) {
      return {
        ok: false,
        error: `Unknown query parameter ${formatKeyForError(key, homeDir)} is not allowed. Allowed: days, format.`,
      };
    }

    values.set(key, val);
  }

  let days = DEFAULT_REPORT_DAYS;
  if (values.has("days")) {
    const rawDays = values.get("days") ?? "";
    if (!/^\d+$/.test(rawDays)) {
      return {
        ok: false,
        error: `Query parameter 'days' must be an integer between ${MIN_REPORT_DAYS} and ${MAX_REPORT_DAYS}.`,
      };
    }
    try {
      days = parseReportDays(rawDays);
    } catch (err) {
      return {
        ok: false,
        error:
          err instanceof ReportValidationError || err instanceof Error
            ? err.message
            : `Query parameter 'days' must be an integer between ${MIN_REPORT_DAYS} and ${MAX_REPORT_DAYS}.`,
      };
    }
  }

  let format: ReportFormat = "json";
  if (values.has("format")) {
    const rawFormat = values.get("format") ?? "";
    if (rawFormat === "json" || rawFormat === "markdown") {
      format = rawFormat;
    } else {
      return {
        ok: false,
        error: "Query parameter 'format' must be strictly 'json' or 'markdown'.",
      };
    }
  }

  return { ok: true, days, format };
}

function defaultSendJson(
  res: ServerResponse,
  statusCode: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
): void {
  if (res.headersSent || res.writableEnded) return;
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload, "utf8"),
    ...SAFE_HEADERS,
    ...extraHeaders,
  });
  res.end(payload);
}

function sendMarkdownResponse(res: ServerResponse, statusCode: number, markdown: string): void {
  if (res.headersSent || res.writableEnded) return;
  res.writeHead(statusCode, {
    "content-type": "text/markdown; charset=utf-8",
    "content-length": Buffer.byteLength(markdown, "utf8"),
    ...SAFE_HEADERS,
  });
  res.end(markdown);
}

function* safeIterateLedgerEntries(store: HeadraceStore): Generator<SpilloverLedgerEntry> {
  try {
    for (const entry of store.iterateLedgerEntries()) {
      yield entry;
    }
  } catch {
    // Degrade gracefully if ledger file is unreadable or missing.
  }
}

/**
 * Strictly read-only Gateway service backing `GET /api/report?days=7..90&format=json|markdown`.
 *
 * Synthesizes a zero-PII Executive Report across forecast, telemetry history, per-repo spend,
 * prompt-cache efficiency, empirical calibration, auth health (`refresh: false`), guardrails,
 * scheduler, alerts, notifications summary (counts only), and optional failover drill summary.
 *
 * Every sub-collector is wrapped in defensive `try/catch` so corrupt or offline signals degrade
 * cleanly instead of returning HTTP 500.
 */
export function createReportService(deps: ReportServiceDeps): ReportService {
  const nowFn = deps.nowMs ?? (() => Date.now());
  const homeDir = deps.homeDir ?? os.homedir();

  async function buildReportImpl(
    daysOrOpts?: number | { days?: number; nowMs?: number },
    maybeNowMs?: number,
  ): Promise<ExecutiveReport> {
    let rawDays: number | undefined;
    let rawNowMs: number | undefined;
    if (typeof daysOrOpts === "object" && daysOrOpts !== null) {
      rawDays = daysOrOpts.days;
      rawNowMs = daysOrOpts.nowMs;
    } else {
      rawDays = daysOrOpts;
      rawNowMs = maybeNowMs;
    }

    const days = parseReportDays(rawDays);
    const atMs = typeof rawNowMs === "number" && Number.isFinite(rawNowMs) ? rawNowMs : nowFn();

    // 0. Accounts snapshot (shallow copy — never mutate live pool)
    let accounts: AccountRecord[] = [];
    try {
      accounts = [...deps.getAccounts()];
    } catch {
      accounts = [];
    }

    // 1. Local telemetry (strictly read-only: NEVER forceRefresh: true)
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

    // 2. Per-repo spend attribution
    let repoSpend: readonly RepoUsageBreakdown[] | undefined;
    try {
      if (deps.getRepoUsage) {
        repoSpend = await deps.getRepoUsage(days, atMs);
      } else if (telemetry) {
        const directRows =
          telemetry.usageByRepo && telemetry.usageByRepo.length > 0
            ? telemetry.usageByRepo
            : telemetry.providers.flatMap((p) => p.usageByRepo ?? []);
        if (directRows.length > 0) {
          repoSpend = directRows;
        }
      }
    } catch {
      repoSpend = undefined;
    }

    // 3. Subscriptions & burn-rate forecast
    let forecast: ForecastReport | undefined;
    try {
      if (deps.forecastService) {
        forecast = await deps.forecastService.getForecast({ days, nowMs: atMs });
      } else {
        let historyPoints: TelemetryHistoryPoint[] = [];
        try {
          historyPoints = readTelemetryHistoryPoints(deps.store, {
            days: Math.max(days, 30),
            nowMs: atMs,
          }).points;
        } catch {
          historyPoints = [];
        }
        let costOverrides: SubscriptionCostOverrideConfig = {};
        try {
          costOverrides = loadSubscriptionCostOverrides(deps.store);
        } catch {
          costOverrides = {};
        }
        let runway: PoolRunwayReport | undefined;
        try {
          if (accounts.length > 0 || telemetry) {
            runway = computePoolRunwayReport({
              accounts,
              telemetry,
              nowMs: atMs,
            });
          }
        } catch {
          runway = undefined;
        }
        if (accounts.length > 0 || historyPoints.length > 0 || telemetry || runway) {
          forecast = computeForecastReport({
            days,
            accounts,
            historyPoints,
            telemetry,
            runway,
            costOverrides,
            nowMs: atMs,
            homeDir,
          });
        }
      }
    } catch {
      forecast = undefined;
    }

    // 4. Telemetry history & subscription ROI analytics
    let history: TelemetryHistoryReport | undefined;
    try {
      if (deps.historyService) {
        history = deps.historyService.getHistoryReport({
          days,
          includeSeries: false,
          nowMs: atMs,
        });
      } else {
        const readRes = readTelemetryHistoryPoints(deps.store, {
          days,
          nowMs: atMs,
        });
        if (readRes.points.length > 0) {
          let costOverrides: SubscriptionCostOverrideConfig = {};
          try {
            costOverrides = loadSubscriptionCostOverrides(deps.store);
          } catch {
            costOverrides = {};
          }
          history = computeSubscriptionRoiAnalytics(readRes.points, {
            days,
            nowMs: atMs,
            costOverrides,
            includeSeries: false,
            totalStoredPoints: readRes.totalStoredPoints,
          });
        }
      }
    } catch {
      history = undefined;
    }

    // 5. Prompt-cache efficiency & sticky routing (strictly read-only: NEVER refresh: true)
    let efficiency: EfficiencyReport | undefined;
    try {
      if (deps.efficiencyService) {
        efficiency = await deps.efficiencyService.getEfficiencyReport({
          hours: DEFAULT_EFFICIENCY_HOURS,
          refresh: false,
          nowMs: atMs,
        });
      } else {
        let auditEntries: AuditEntry[] = [];
        try {
          auditEntries = deps.store.readRecentAudit(500);
        } catch {
          auditEntries = [];
        }
        let customModels: Record<string, ModelSpec> | undefined;
        try {
          customModels = deps.store.loadCustomModels().models;
        } catch {
          customModels = undefined;
        }
        let stickySnapshot: StickyRoutingWindowStats | undefined;
        if (deps.getStickyRoutingSnapshot) {
          try {
            stickySnapshot = deps.getStickyRoutingSnapshot();
          } catch {
            stickySnapshot = undefined;
          }
        }
        efficiency = computeEfficiencyReport({
          hours: DEFAULT_EFFICIENCY_HOURS,
          telemetry,
          ledgerEntries: safeIterateLedgerEntries(deps.store),
          auditEntries,
          stickySnapshot,
          customModels,
          nowMs: atMs,
          homeDir,
        });
      }
    } catch {
      efficiency = undefined;
    }

    // 6. Empirical model calibration (read-only compute — never apply/reset)
    let calibration: CalibrationReport | undefined;
    try {
      if (deps.calibrationService) {
        calibration = deps.calibrationService.getCalibration({
          windowDays: days,
          nowMs: atMs,
        });
      } else {
        let customBenchmarkPriors: ReturnType<HeadraceStore["loadCustomModels"]>["benchmarkPriors"];
        try {
          customBenchmarkPriors = deps.store.loadCustomModels().benchmarkPriors;
        } catch {
          customBenchmarkPriors = undefined;
        }
        calibration = computeStoreCalibration(deps.store, {
          windowDays: days,
          customBenchmarkPriors,
          nowMs: atMs,
        });
      }
    } catch {
      calibration = undefined;
    }

    // 7. Auth health supervisor (strictly read-only: NEVER refresh: true)
    let authHealth: AuthHealthSupervisorReport | undefined;
    try {
      if (deps.authHealthService) {
        authHealth = await deps.authHealthService.getHealthPayload({
          refresh: false,
          nowMs: atMs,
        });
      } else if (accounts.length > 0 || telemetry) {
        authHealth = buildAuthHealthReport({
          accounts,
          telemetry,
          nowMs: atMs,
          homeDir,
        });
      }
    } catch {
      authHealth = undefined;
    }

    // 8. Guardrails config & read-only evaluation
    let guardrailsConfig: GuardrailsConfig | undefined;
    let guardrailsEvaluation: GuardrailEvaluationResult | undefined;
    try {
      guardrailsConfig = deps.guardrailsService
        ? deps.guardrailsService.getConfig()
        : loadGuardrailsConfig(deps.store);
    } catch {
      guardrailsConfig = undefined;
    }
    try {
      if (deps.guardrailsService) {
        const currentSpend = deps.guardrailsService.getCurrentSpend(atMs);
        guardrailsEvaluation = deps.guardrailsService.evaluate({
          trafficClass: "interactive",
          nowMs: atMs,
          currentSpend,
          ...(guardrailsConfig ? { configOverride: guardrailsConfig } : {}),
        });
      } else if (guardrailsConfig) {
        const currentSpend = computeCurrentSpendFromStore(deps.store, atMs);
        guardrailsEvaluation = evaluateGuardrails({
          accounts,
          config: guardrailsConfig,
          trafficClass: "interactive",
          currentSpend,
          nowMs: atMs,
        });
      }
    } catch {
      guardrailsEvaluation = undefined;
    }

    // 9. Scheduled tasks summary (read-only listing — never tick or run)
    let schedules: readonly ScheduledTaskRecord[] | undefined;
    try {
      schedules = deps.getSchedules
        ? await deps.getSchedules(atMs)
        : listSchedules(deps.store, homeDir);
    } catch {
      schedules = undefined;
    }

    // 10. Alerts summary (read-only listing — never evaluateNow or ack)
    let alertsSummary: AlertsSummary | undefined;
    let activeAlerts: readonly QuotaAlertRecord[] | undefined;
    try {
      if (deps.alertService) {
        const listed = deps.alertService.listAlerts({ status: "open", homeDir });
        alertsSummary = listed.summary;
        activeAlerts = listed.alerts;
      } else {
        const alertState = loadAlertStateFromStore(deps.store);
        alertsSummary = summarizeAlertState(alertState);
        activeAlerts = alertState.alerts;
      }
    } catch {
      alertsSummary = undefined;
      activeAlerts = undefined;
    }

    // 11. Notifications summary (counts & booleans ONLY — never raw webhook URLs)
    let notificationsSummary: NotificationsSummary | undefined;
    try {
      if (deps.getNotificationsSummary) {
        notificationsSummary = await deps.getNotificationsSummary(atMs);
      } else {
        const rawNotifConfig = loadNotificationsConfig(deps.store, homeDir);
        const safeNotifConfig = projectSafeNotificationsConfig(rawNotifConfig, homeDir);
        const notifState = loadNotificationsState(deps.store, homeDir);
        notificationsSummary = computeNotificationsSummary(safeNotifConfig, notifState, {
          nowMs: atMs,
          legacyEnvActive: Boolean(deps.legacyEnvNotificationsActive),
        });
      }
    } catch {
      notificationsSummary = undefined;
    }

    // 12. Optional failover chaos drill summary (Pillar 2 hook)
    let drill: ExecutiveReportDrillSummary | undefined;
    if (deps.getDrillSummary) {
      try {
        drill = await deps.getDrillSummary(atMs);
      } catch {
        drill = undefined;
      }
    }

    const report = buildExecutiveReport({
      days,
      nowMs: atMs,
      homeDir,
      ...(deps.headraceVersion ? { headraceVersion: deps.headraceVersion } : {}),
      ...(forecast ? { forecast } : {}),
      ...(history ? { history } : {}),
      ...(repoSpend ? { repoSpend } : {}),
      ...(efficiency ? { efficiency } : {}),
      ...(calibration ? { calibration } : {}),
      ...(authHealth ? { authHealth } : {}),
      ...(guardrailsConfig ? { guardrailsConfig } : {}),
      ...(guardrailsEvaluation ? { guardrailsEvaluation } : {}),
      ...(schedules ? { schedules } : {}),
      ...(alertsSummary ? { alertsSummary } : {}),
      ...(activeAlerts ? { activeAlerts } : {}),
      ...(notificationsSummary ? { notificationsSummary } : {}),
      ...(drill ? { drill } : {}),
    });

    return projectSafeExecutiveReport(report, homeDir);
  }

  async function handleHttpRequestImpl(
    req: IncomingMessage,
    res: ServerResponse,
    pathnameOrUrl: string | URL,
    urlOrHelpers?: URL | ReportHttpHelpers,
    maybeHelpers?: ReportHttpHelpers,
  ): Promise<boolean> {
    let pathname: string;
    let url: URL;
    let helpers: ReportHttpHelpers | undefined;

    if (typeof pathnameOrUrl === "string") {
      pathname = pathnameOrUrl;
      url =
        urlOrHelpers instanceof URL
          ? urlOrHelpers
          : new URL(req.url ?? pathname, "http://127.0.0.1");
      helpers = maybeHelpers;
    } else {
      url = pathnameOrUrl;
      pathname = url.pathname;
      helpers = urlOrHelpers && !(urlOrHelpers instanceof URL) ? urlOrHelpers : undefined;
    }

    const isBaseRoute = pathname === REPORT_ROUTE_PATH;
    const isSubpath = pathname.startsWith(REPORT_ROUTE_PREFIX);
    if (!isBaseRoute && !isSubpath) {
      return false;
    }

    const sendJson: ReportHttpHelpers["sendJson"] = helpers?.sendJson ?? defaultSendJson;

    if (isSubpath) {
      sendJson(res, 404, { error: "Report endpoint not found." }, SAFE_HEADERS);
      return true;
    }

    const method = (req.method ?? "GET").toUpperCase();
    if (method !== "GET") {
      if (typeof res.setHeader === "function") {
        res.setHeader("Allow", "GET");
      }
      const safeMethod = /^[A-Z]{1,16}$/.test(method) ? `'${method}'` : "supplied";
      sendJson(
        res,
        405,
        {
          error:
            scrubReportText(
              `Method ${safeMethod} not allowed on '${REPORT_ROUTE_PATH}'. Use GET.`,
              homeDir,
            ) || "Method not allowed. Use GET.",
        },
        {
          ...SAFE_HEADERS,
          allow: "GET",
        },
      );
      return true;
    }

    const queryRes = parseReportQuery(url, req.url, homeDir);
    if (!queryRes.ok) {
      sendJson(
        res,
        400,
        {
          error: scrubReportText(queryRes.error, homeDir) || "Invalid report query.",
        },
        SAFE_HEADERS,
      );
      return true;
    }

    try {
      const report = await buildReportImpl(queryRes.days, nowFn());
      if (queryRes.format === "markdown") {
        const markdown = formatExecutiveReportMarkdown(report, homeDir);
        sendMarkdownResponse(res, 200, markdown);
      } else {
        sendJson(res, 200, report, SAFE_HEADERS);
      }
    } catch (err) {
      if (err instanceof ReportValidationError) {
        sendJson(
          res,
          400,
          {
            error: scrubReportText(err.message, homeDir) || "Invalid report query.",
          },
          SAFE_HEADERS,
        );
        return true;
      }
      sendJson(res, 500, { error: "Internal server error." }, SAFE_HEADERS);
    }

    return true;
  }

  return {
    buildReport: buildReportImpl as ReportService["buildReport"],
    handleHttpRequest: handleHttpRequestImpl as ReportService["handleHttpRequest"],
  };
}
