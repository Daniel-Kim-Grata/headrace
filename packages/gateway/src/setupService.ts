import type http from "node:http";
import {
  type SafeHarnessAuditReport,
  auditHarnesses,
  projectSafeHarnessAudit,
} from "@headrace/core";

export interface SetupServiceDeps {
  homeDir?: string;
  nowMs?: () => number;
}

export interface SetupHttpHelpers {
  sendJson: (
    res: http.ServerResponse,
    statusCode: number,
    payload: unknown,
    extraHeaders?: Record<string, string>,
  ) => void;
}

export interface SetupService {
  getStatus(): SafeHarnessAuditReport;
  handleHttpRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    url: URL,
    helpers: SetupHttpHelpers,
  ): Promise<boolean>;
}

/**
 * Strictly read-only HTTP route handler for `/api/setup/status`:
 * - `GET /api/setup/status`: returns the zero-PII `SafeHarnessAuditReport` projection.
 * - Non-GET methods on `/api/setup/status`: returns `405` with `Allow: GET`.
 */
export async function handleSetupHttpRequest(
  service: SetupService,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
  helpers: SetupHttpHelpers,
): Promise<boolean> {
  if (url.pathname !== "/api/setup/status") {
    return false;
  }

  const method = (req.method ?? "GET").toUpperCase();
  if (method !== "GET") {
    helpers.sendJson(
      res,
      405,
      {
        error: `Method '${method}' not allowed for /api/setup/status. Use GET.`,
      },
      { Allow: "GET" },
    );
    return true;
  }

  const report = service.getStatus();
  helpers.sendJson(res, 200, report);
  return true;
}

export function createSetupService(deps: SetupServiceDeps): SetupService {
  const nowFn = deps.nowMs ?? (() => Date.now());

  const service: SetupService = {
    getStatus: () =>
      projectSafeHarnessAudit(
        auditHarnesses({
          homeDir: deps.homeDir,
          nowMs: nowFn(),
        }),
      ),

    async handleHttpRequest(req, res, url, helpers) {
      return handleSetupHttpRequest(service, req, res, url, helpers);
    },
  };

  return service;
}
