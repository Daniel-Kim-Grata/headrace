import type { IncomingMessage, ServerResponse } from "node:http";
import {
  type AccountRecord,
  DEFAULT_HISTORY_MAX_POINTS,
  type HeadraceStore,
  type LocalTelemetrySnapshot,
  type ProviderKind,
  type SpilloverLedgerSummary,
  type TelemetryHistoryPoint,
  type TelemetryHistoryReport,
  type TelemetryHistorySource,
  appendTelemetryHistoryPoint,
  assertSafeAccountId,
  buildTelemetryHistoryPoint,
  computeSubscriptionRoiAnalytics,
  loadSubscriptionCostOverrides,
  readTelemetryHistoryPoints,
} from "@headrace/core";
import { httpError } from "./httpError.js";

const VALID_PROVIDERS: ReadonlySet<ProviderKind> = new Set([
  "openai",
  "anthropic",
  "google",
  "antigravity",
  "openrouter",
  "local",
  "custom",
]);

const ALLOWED_MCP_HISTORY_KEYS = new Set([
  "days",
  "provider",
  "accountId",
  "includeSeries",
  "maxSeriesPoints",
]);

export interface HistoryServiceDeps {
  store: HeadraceStore;
  getAccounts: () => readonly AccountRecord[];
  homeDir?: string;
  maxPoints?: number;
  nowMs?: () => number;
}

export interface HistoryHttpHelpers {
  sendJson: (res: ServerResponse, statusCode: number, body: unknown) => void;
}

export interface HistoryReportOptions {
  days?: number;
  provider?: ProviderKind;
  accountId?: string;
  maxSeriesPoints?: number;
  includeSeries?: boolean;
  nowMs?: number;
}

export interface HistoryService {
  recordSyncSnapshot(params: {
    accounts?: readonly AccountRecord[];
    telemetry?: LocalTelemetrySnapshot;
    savings?: SpilloverLedgerSummary;
    source: TelemetryHistorySource;
    nowMs?: number;
  }): Promise<{ point: TelemetryHistoryPoint; compacted: boolean; totalPoints: number }>;
  getHistoryReport(opts?: HistoryReportOptions): TelemetryHistoryReport;
  handleHttpRequest(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    helpers: HistoryHttpHelpers,
  ): Promise<boolean>;
}

/**
 * Builds the Gateway Telemetry History Service backed by the bounded atomic
 * ring buffer (`$HEADRACE_HOME/state/telemetry-history.jsonl`).
 */
export function createHistoryService(deps: HistoryServiceDeps): HistoryService {
  const nowFn = deps.nowMs ?? (() => Date.now());
  const homeDir = deps.homeDir ?? deps.store.homeDir;
  const maxPoints = deps.maxPoints ?? DEFAULT_HISTORY_MAX_POINTS;

  const service: HistoryService = {
    async recordSyncSnapshot(params) {
      const nowMs = params.nowMs ?? nowFn();
      const accounts = params.accounts ?? deps.getAccounts();
      const point = buildTelemetryHistoryPoint({
        accounts,
        telemetry: params.telemetry,
        savings: params.savings,
        source: params.source,
        nowMs,
        homeDir,
      });
      const result = await appendTelemetryHistoryPoint(deps.store, point, { maxPoints });
      return {
        point,
        compacted: result.compacted,
        totalPoints: result.totalPoints,
      };
    },

    getHistoryReport(opts = {}) {
      const nowMs = opts.nowMs ?? nowFn();
      const days = Math.max(1, Math.min(90, Math.floor(opts.days ?? 7)));
      const maxSeriesPoints = Math.max(12, Math.min(240, Math.floor(opts.maxSeriesPoints ?? 96)));
      const includeSeries = opts.includeSeries !== false;

      const { points, totalStoredPoints } = readTelemetryHistoryPoints(deps.store, {
        days,
        nowMs,
      });
      const costOverrides = loadSubscriptionCostOverrides(deps.store);

      return computeSubscriptionRoiAnalytics(points, {
        days,
        nowMs,
        providerFilter: opts.provider,
        accountIdFilter: opts.accountId,
        costOverrides,
        maxSeriesPoints,
        includeSeries,
        totalStoredPoints,
        maxPoints,
      });
    },

    async handleHttpRequest(req, res, url, helpers) {
      return handleHistoryHttpRequest(service, req, res, url, helpers);
    },
  };

  return service;
}

function parseStrictBoundedIntQuery(
  raw: string | null,
  name: string,
  min: number,
  max: number,
): number | undefined {
  if (raw === null || raw.trim() === "") return undefined;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw httpError(400, `Query parameter '${name}' must be an integer between ${min} and ${max}.`);
  }
  const parsed = Number(trimmed);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw httpError(400, `Query parameter '${name}' must be an integer between ${min} and ${max}.`);
  }
  return parsed;
}

/**
 * HTTP route handler for `GET /api/history`:
 * `?days=1..90&provider=<p>&accountId=<id>&maxSeriesPoints=12..240&includeSeries=true|false`
 */
export async function handleHistoryHttpRequest(
  service: HistoryService,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  helpers: HistoryHttpHelpers,
): Promise<boolean> {
  const method = (req.method ?? "GET").toUpperCase();
  if (method !== "GET" || url.pathname !== "/api/history") {
    return false;
  }

  const days = parseStrictBoundedIntQuery(url.searchParams.get("days"), "days", 1, 90);
  const maxSeriesPoints = parseStrictBoundedIntQuery(
    url.searchParams.get("maxSeriesPoints"),
    "maxSeriesPoints",
    12,
    240,
  );

  let provider: ProviderKind | undefined;
  const rawProvider = url.searchParams.get("provider");
  if (rawProvider !== null && rawProvider.trim() !== "") {
    const normalized = rawProvider.trim().toLowerCase() as ProviderKind;
    if (!VALID_PROVIDERS.has(normalized)) {
      throw httpError(
        400,
        `Invalid provider filter '${rawProvider.trim()}'. Expected one of: ${[...VALID_PROVIDERS].join(", ")}.`,
      );
    }
    provider = normalized;
  }

  let accountId: string | undefined;
  const rawAccountId = url.searchParams.get("accountId");
  if (rawAccountId !== null && rawAccountId.trim() !== "") {
    try {
      accountId = assertSafeAccountId(rawAccountId);
    } catch (err) {
      throw httpError(400, err instanceof Error ? err.message : "Invalid accountId parameter.");
    }
  }

  let includeSeries: boolean | undefined;
  const rawIncludeSeries = url.searchParams.get("includeSeries");
  if (rawIncludeSeries !== null && rawIncludeSeries.trim() !== "") {
    const lower = rawIncludeSeries.trim().toLowerCase();
    if (lower === "true" || lower === "1") {
      includeSeries = true;
    } else if (lower === "false" || lower === "0") {
      includeSeries = false;
    } else {
      throw httpError(
        400,
        "Query parameter 'includeSeries' must be a boolean ('true' or 'false').",
      );
    }
  }

  const report = service.getHistoryReport({
    ...(days !== undefined ? { days } : {}),
    ...(provider ? { provider } : {}),
    ...(accountId ? { accountId } : {}),
    ...(maxSeriesPoints !== undefined ? { maxSeriesPoints } : {}),
    ...(includeSeries !== undefined ? { includeSeries } : {}),
  });

  helpers.sendJson(res, 200, report);
  return true;
}

export interface HistoryMcpToolDefinition {
  name: "headrace_history";
  description: string;
  inputSchema: Record<string, unknown>;
}

/**
 * MCP tool #26 (`headrace_history`): read-only telemetry history & subscription ROI
 * analytics (works in both live gateway mode and offline direct stdio mode).
 */
export const HEADRACE_HISTORY_MCP_TOOL: HistoryMcpToolDefinition = {
  name: "headrace_history",
  description:
    "Query persisted zero-PII telemetry history ring buffer and compute subscription ROI, cost efficiency, weekly utilization, reset waste, peak UTC burn hours, and quota trend series.",
  inputSchema: {
    type: "object",
    properties: {
      days: {
        type: "integer",
        minimum: 1,
        maximum: 90,
        description: "Lookback window in days (1..90, default 7).",
      },
      provider: {
        type: "string",
        enum: ["openai", "anthropic", "google", "antigravity", "openrouter", "local", "custom"],
        description: "Optional provider filter.",
      },
      accountId: {
        type: "string",
        description: "Optional account ID filter.",
      },
      includeSeries: {
        type: "boolean",
        description: "Include downsampled quota sparklines and burn timeline (default true).",
      },
      maxSeriesPoints: {
        type: "integer",
        minimum: 12,
        maximum: 240,
        description: "Maximum points per returned series (12..240, default 96).",
      },
    },
    additionalProperties: false,
  },
};

export interface HistoryMcpContext {
  historyService?: HistoryService;
  store?: HeadraceStore;
  nowMs?: number;
  maxPoints?: number;
}

export class HistoryMcpParamError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HistoryMcpParamError";
  }
}

/**
 * Executes MCP tool #26 (`headrace_history`) in either live gateway mode
 * (`ctx.historyService`) or offline direct mode (`ctx.store`).
 */
export async function handleHistoryMcpCall(
  args: Record<string, unknown>,
  ctx: HistoryMcpContext,
): Promise<TelemetryHistoryReport> {
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    throw new HistoryMcpParamError("MCP arguments must be a JSON object.");
  }

  for (const key of Object.keys(args)) {
    if (!ALLOWED_MCP_HISTORY_KEYS.has(key)) {
      throw new HistoryMcpParamError(`Unknown parameter '${key}' for tool 'headrace_history'.`);
    }
  }

  let days: number | undefined;
  if (args.days !== undefined) {
    if (
      typeof args.days !== "number" ||
      !Number.isInteger(args.days) ||
      args.days < 1 ||
      args.days > 90
    ) {
      throw new HistoryMcpParamError("MCP parameter 'days' must be an integer between 1 and 90.");
    }
    days = args.days;
  }

  let provider: ProviderKind | undefined;
  if (args.provider !== undefined) {
    if (typeof args.provider !== "string") {
      throw new HistoryMcpParamError("MCP parameter 'provider' must be a string.");
    }
    const normalized = args.provider.trim().toLowerCase() as ProviderKind;
    if (!VALID_PROVIDERS.has(normalized)) {
      throw new HistoryMcpParamError(
        `MCP parameter 'provider' must be one of: ${[...VALID_PROVIDERS].join(", ")}.`,
      );
    }
    provider = normalized;
  }

  let accountId: string | undefined;
  if (args.accountId !== undefined) {
    if (typeof args.accountId !== "string" || !args.accountId.trim()) {
      throw new HistoryMcpParamError("MCP parameter 'accountId' must be a non-empty string.");
    }
    try {
      accountId = assertSafeAccountId(args.accountId);
    } catch (err) {
      throw new HistoryMcpParamError(err instanceof Error ? err.message : "Invalid accountId.");
    }
  }

  let includeSeries: boolean | undefined;
  if (args.includeSeries !== undefined) {
    if (typeof args.includeSeries !== "boolean") {
      throw new HistoryMcpParamError("MCP parameter 'includeSeries' must be a boolean.");
    }
    includeSeries = args.includeSeries;
  }

  let maxSeriesPoints: number | undefined;
  if (args.maxSeriesPoints !== undefined) {
    if (
      typeof args.maxSeriesPoints !== "number" ||
      !Number.isInteger(args.maxSeriesPoints) ||
      args.maxSeriesPoints < 12 ||
      args.maxSeriesPoints > 240
    ) {
      throw new HistoryMcpParamError(
        "MCP parameter 'maxSeriesPoints' must be an integer between 12 and 240.",
      );
    }
    maxSeriesPoints = args.maxSeriesPoints;
  }

  if (ctx.historyService) {
    return ctx.historyService.getHistoryReport({
      ...(days !== undefined ? { days } : {}),
      ...(provider ? { provider } : {}),
      ...(accountId ? { accountId } : {}),
      ...(includeSeries !== undefined ? { includeSeries } : {}),
      ...(maxSeriesPoints !== undefined ? { maxSeriesPoints } : {}),
      ...(ctx.nowMs !== undefined ? { nowMs: ctx.nowMs } : {}),
    });
  }

  if (!ctx.store) {
    throw new Error("Telemetry history store is not configured.");
  }

  const effectiveDays = days ?? 7;
  const nowMs = ctx.nowMs ?? Date.now();
  const { points, totalStoredPoints } = readTelemetryHistoryPoints(ctx.store, {
    days: effectiveDays,
    nowMs,
  });
  const costOverrides = loadSubscriptionCostOverrides(ctx.store);

  return computeSubscriptionRoiAnalytics(points, {
    days: effectiveDays,
    nowMs,
    providerFilter: provider,
    accountIdFilter: accountId,
    costOverrides,
    maxSeriesPoints: maxSeriesPoints ?? 96,
    includeSeries: includeSeries !== false,
    totalStoredPoints,
    maxPoints: ctx.maxPoints ?? DEFAULT_HISTORY_MAX_POINTS,
  });
}
