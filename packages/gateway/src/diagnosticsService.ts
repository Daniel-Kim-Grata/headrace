import type http from "node:http";
import {
  type AccountRecord,
  type DiagnosticBundle,
  type HeadraceStore,
  type PoolRunwayReport,
  buildDiagnosticBundle,
  formatDiagnosticBundleMarkdown,
  inspectGuardrailsHealth,
  projectSafeDiagnosticBundle,
} from "@headrace/core";
import type { AlertService } from "./alertService.js";
import type { CalibrationService } from "./calibrationService.js";
import type { GuardrailsService } from "./guardrailsService.js";
import type { SanitizedHostHeadroomReport } from "./mcp.js";
import type { SetupService } from "./setupService.js";

const DIAGNOSTICS_BUNDLE_PATH = "/api/diagnostics/bundle";
const ALLOWED_QUERY_KEYS = new Set(["format"]);
const FORBIDDEN_PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const FORBIDDEN_HOST_PATH_KEYS = new Set([
  "cwd",
  "home",
  "path",
  "homedir",
  "workspacepath",
  "repodir",
]);
const SAFE_QUERY_KEY_DISPLAY_REGEX = /^[a-zA-Z0-9_.-]{1,40}$/;

export interface DiagnosticsServiceDeps {
  store: HeadraceStore;
  getAccounts: () => readonly AccountRecord[];
  getRunwayReport: (nowMs?: number) => PoolRunwayReport;
  guardrailsService: GuardrailsService;
  calibrationService: CalibrationService;
  alertService: AlertService;
  setupService: SetupService;
  getHostHeadroom: (nowMs: number) => SanitizedHostHeadroomReport;
  plistDir?: string;
  homeDir?: string;
  nowMs?: () => number;
}

export interface DiagnosticsHttpHelpers {
  sendJson: (
    res: http.ServerResponse,
    statusCode: number,
    payload: unknown,
    extraHeaders?: Record<string, string>,
  ) => void;
}

export interface DiagnosticsService {
  getBundle(nowMs?: number): DiagnosticBundle;
  handleHttpRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    url: URL,
    helpers: DiagnosticsHttpHelpers,
  ): Promise<boolean>;
}

function formatKeyForError(key: string): string {
  return SAFE_QUERY_KEY_DISPLAY_REGEX.test(key) ? `'${key}'` : "supplied";
}

function parseBundleFormatQuery(
  url: URL,
): { ok: true; format: "json" | "md" } | { ok: false; error: string } {
  const seenKeys = new Set<string>();
  for (const key of url.searchParams.keys()) {
    const trimmed = key.trim();
    const lower = trimmed.toLowerCase();
    if (FORBIDDEN_PROTO_KEYS.has(key) || FORBIDDEN_PROTO_KEYS.has(lower)) {
      return { ok: false, error: `Forbidden prototype query parameter ${formatKeyForError(key)}.` };
    }
    if (FORBIDDEN_HOST_PATH_KEYS.has(lower)) {
      return {
        ok: false,
        error: `Forbidden host-path query parameter ${formatKeyForError(key)} is not allowed.`,
      };
    }
    if (!ALLOWED_QUERY_KEYS.has(key)) {
      return {
        ok: false,
        error: `Unknown query parameter ${formatKeyForError(key)} is not allowed. Allowed: format.`,
      };
    }
    if (seenKeys.has(key)) {
      return {
        ok: false,
        error: `Duplicate query parameter '${key}' is not allowed.`,
      };
    }
    seenKeys.add(key);
  }

  const formatValues = url.searchParams.getAll("format");
  if (formatValues.length > 1) {
    return { ok: false, error: "Duplicate query parameter 'format' is not allowed." };
  }
  if (formatValues.length === 0) {
    return { ok: true, format: "json" };
  }
  const rawFormat = formatValues[0] ?? "";
  if (rawFormat !== "json" && rawFormat !== "md") {
    return { ok: false, error: "Query parameter 'format' must be 'json' or 'md'." };
  }
  return { ok: true, format: rawFormat };
}

function mapHostHeadroomToBundle(
  report: SanitizedHostHeadroomReport,
): DiagnosticBundle["hostHeadroom"] {
  const snap = report.snapshot;
  const usedMemoryPercent = Number.isFinite(snap.memoryFreePercent)
    ? Math.max(0, Math.min(100, Math.round((100 - snap.memoryFreePercent) * 10) / 10))
    : snap.totalMemMb > 0
      ? Math.max(
          0,
          Math.min(
            100,
            Math.round(((snap.totalMemMb - snap.freeMemMb) / snap.totalMemMb) * 1000) / 10,
          ),
        )
      : 0;

  return {
    platform: snap.platform,
    arch: process.arch,
    cpuCount: snap.cpuCount,
    loadAvg1m: snap.loadAvg1m,
    totalMemoryMb: snap.totalMemMb,
    freeMemoryMb: snap.freeMemMb,
    usedMemoryPercent,
    ...(snap.freeDiskGb !== undefined ? { freeDiskGb: snap.freeDiskGb } : {}),
    ...(snap.swapUsedPercent !== undefined ? { swapUsedPercent: snap.swapUsedPercent } : {}),
    admitted: report.evaluation.admitted,
    reasons: [...report.evaluation.reasons],
  };
}

function sendMarkdownResponse(
  res: http.ServerResponse,
  statusCode: number,
  markdown: string,
  extraHeaders?: Record<string, string>,
): void {
  if (res.headersSent || res.writableEnded || res.destroyed) return;
  res.writeHead(statusCode, {
    "content-type": "text/markdown; charset=utf-8",
    "content-length": Buffer.byteLength(markdown, "utf8"),
    "x-content-type-options": "nosniff",
    "cache-control": "no-store",
    ...extraHeaders,
  });
  res.end(markdown);
}

/**
 * Strictly read-only HTTP route handler for `GET /api/diagnostics/bundle?format=json|md`:
 * - Enforces `GET` only (`405` + `Allow: GET`).
 * - Rejects duplicate, invalid, unknown, prototype, or host-path query params with `400`.
 * - Sets `X-Content-Type-Options: nosniff`, `Cache-Control: no-store`, and `Content-Disposition`.
 */
export async function handleDiagnosticsHttpRequest(
  service: DiagnosticsService,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
  helpers: DiagnosticsHttpHelpers,
): Promise<boolean> {
  if (url.pathname !== DIAGNOSTICS_BUNDLE_PATH) {
    return false;
  }

  const method = (req.method ?? "GET").toUpperCase();
  if (method !== "GET") {
    helpers.sendJson(
      res,
      405,
      { error: `Method '${method}' not allowed for ${DIAGNOSTICS_BUNDLE_PATH}. Use GET.` },
      {
        allow: "GET",
        "x-content-type-options": "nosniff",
        "cache-control": "no-store",
      },
    );
    return true;
  }

  const parsedQuery = parseBundleFormatQuery(url);
  if (!parsedQuery.ok) {
    helpers.sendJson(
      res,
      400,
      { error: parsedQuery.error },
      {
        "x-content-type-options": "nosniff",
        "cache-control": "no-store",
      },
    );
    return true;
  }

  const bundle = service.getBundle();
  const ext = parsedQuery.format === "md" ? "md" : "json";
  const contentDisposition = `attachment; filename="headrace-diagnostics-bundle.${ext}"`;

  if (parsedQuery.format === "md") {
    const markdown = formatDiagnosticBundleMarkdown(bundle);
    sendMarkdownResponse(res, 200, markdown, {
      "content-disposition": contentDisposition,
    });
    return true;
  }

  helpers.sendJson(res, 200, bundle, {
    "content-type": "application/json; charset=utf-8",
    "x-content-type-options": "nosniff",
    "cache-control": "no-store",
    "content-disposition": contentDisposition,
  });
  return true;
}

export function createDiagnosticsService(deps: DiagnosticsServiceDeps): DiagnosticsService {
  const nowFn = deps.nowMs ?? (() => Date.now());

  const service: DiagnosticsService = {
    getBundle(atMs?: number): DiagnosticBundle {
      const tick = atMs ?? nowFn();
      const accounts = deps.getAccounts();
      const runway = deps.getRunwayReport(tick);

      // Avoid throwing if guardrails.json is a symlink or unreadable; inspectGuardrailsHealth reports it safely.
      let guardrailsConfig: ReturnType<GuardrailsService["getConfig"]> | undefined;
      if (inspectGuardrailsHealth(deps.store).status === "valid") {
        try {
          guardrailsConfig = deps.guardrailsService.getConfig();
        } catch {
          guardrailsConfig = undefined;
        }
      }

      let currentSpend: { dailyUsd: number; monthlyUsd: number } | undefined;
      try {
        currentSpend = deps.guardrailsService.getCurrentSpend(tick);
      } catch {
        currentSpend = { dailyUsd: 0, monthlyUsd: 0 };
      }

      let calibration: ReturnType<CalibrationService["getCalibration"]> | undefined;
      try {
        calibration = deps.calibrationService.getCalibration({ nowMs: tick });
      } catch {
        calibration = undefined;
      }

      let alertsSummary: DiagnosticBundle["alerts"] | undefined;
      try {
        alertsSummary = deps.alertService.listAlerts({ status: "open" }).summary;
      } catch {
        alertsSummary = undefined;
      }

      const harnessAudit = deps.setupService.getStatus();
      const hostHeadroom = mapHostHeadroomToBundle(deps.getHostHeadroom(tick));

      const raw = buildDiagnosticBundle({
        store: deps.store,
        accounts,
        runway,
        ...(guardrailsConfig ? { guardrailsConfig } : {}),
        ...(currentSpend ? { currentSpend } : {}),
        ...(calibration ? { calibration } : {}),
        ...(alertsSummary ? { alertsSummary } : {}),
        harnessAudit,
        hostHeadroom,
        ...(deps.plistDir ? { plistDir: deps.plistDir } : {}),
        ...(deps.homeDir ? { homeDir: deps.homeDir } : {}),
        nowMs: tick,
      });

      return projectSafeDiagnosticBundle(raw, deps.homeDir ?? deps.store.homeDir);
    },

    async handleHttpRequest(
      req: http.IncomingMessage,
      res: http.ServerResponse,
      url: URL,
      helpers: DiagnosticsHttpHelpers,
    ): Promise<boolean> {
      return handleDiagnosticsHttpRequest(service, req, res, url, helpers);
    },
  };

  return service;
}
