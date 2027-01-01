import type http from "node:http";
import {
  type ArenaRunRecord,
  type SwarmRunRecord,
  assertSafeReplayId,
  buildArenaReplay,
  buildSwarmReplay,
  formatReplayMarkdown,
} from "@headrace/core";

const SWARM_EXPORT_REGEX = /^\/api\/swarms\/([^/]+)\/export$/;
const ARENA_EXPORT_REGEX = /^\/api\/arena\/([^/]+)\/export$/;

export interface ReplayServiceDeps {
  getSwarmRun: (swarmId: string) => SwarmRunRecord | null;
  getArenaRun: (arenaId: string) => ArenaRunRecord | null;
  homeDir?: string;
  nowMs?: () => number;
}

export interface ReplayHttpHelpers {
  sendJson: (
    res: http.ServerResponse,
    statusCode: number,
    payload: unknown,
    extraHeaders?: Record<string, string>,
  ) => void;
}

export interface ReplayService {
  handleHttpRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    url: URL,
    helpers: ReplayHttpHelpers,
  ): Promise<boolean>;
}

function sendMarkdown(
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
 * HTTP export handler for `GET /api/swarms/:id/export` and `GET /api/arena/:id/export`.
 * Supports `?format=md` (default) and `?format=json` with strict ID validation and zero-PII replay output.
 */
export function createReplayService(deps: ReplayServiceDeps): ReplayService {
  return {
    async handleHttpRequest(req, res, url, helpers) {
      const swarmMatch = SWARM_EXPORT_REGEX.exec(url.pathname);
      const arenaMatch = swarmMatch ? null : ARENA_EXPORT_REGEX.exec(url.pathname);
      if (!swarmMatch && !arenaMatch) {
        return false;
      }

      const kind: "swarm" | "arena" = swarmMatch ? "swarm" : "arena";
      const rawEncodedId = (swarmMatch ? swarmMatch[1] : arenaMatch?.[1]) ?? "";
      const method = (req.method ?? "GET").toUpperCase();

      if (method !== "GET") {
        helpers.sendJson(
          res,
          405,
          { error: `Method '${method}' not allowed on replay export endpoint. Use GET.` },
          { allow: "GET" },
        );
        return true;
      }

      let decodedId: string;
      try {
        decodedId = decodeURIComponent(rawEncodedId);
      } catch {
        helpers.sendJson(res, 400, { error: `Invalid URL encoding in ${kind} ID.` });
        return true;
      }

      let safeId: string;
      try {
        safeId = assertSafeReplayId(decodedId, `${kind} ID`);
      } catch (err) {
        helpers.sendJson(res, 400, {
          error: err instanceof Error ? err.message : `Invalid ${kind} ID.`,
        });
        return true;
      }

      const formatValues = url.searchParams.getAll("format");
      if (formatValues.length > 1) {
        helpers.sendJson(res, 400, {
          error: "Duplicate query parameter 'format' is not allowed.",
        });
        return true;
      }
      const format = formatValues.length === 1 ? (formatValues[0] ?? "") : "md";
      if (format !== "md" && format !== "json") {
        helpers.sendJson(res, 400, {
          error: "Query parameter 'format' must be 'md' or 'json'.",
        });
        return true;
      }

      const record = kind === "swarm" ? deps.getSwarmRun(safeId) : deps.getArenaRun(safeId);
      if (!record) {
        helpers.sendJson(res, 404, {
          error: `${kind === "swarm" ? "Swarm" : "Arena"} '${safeId}' not found.`,
        });
        return true;
      }

      const doc =
        kind === "swarm"
          ? buildSwarmReplay(record as SwarmRunRecord, { homeDir: deps.homeDir })
          : buildArenaReplay(record as ArenaRunRecord, { homeDir: deps.homeDir });

      const ext = format === "json" ? "json" : "md";
      const contentDisposition = `attachment; filename="headrace-${kind}-${safeId}.${ext}"`;

      if (format === "json") {
        helpers.sendJson(res, 200, doc, {
          "content-disposition": contentDisposition,
          "x-content-type-options": "nosniff",
          "cache-control": "no-store",
        });
        return true;
      }

      const markdown = formatReplayMarkdown(doc);
      sendMarkdown(res, 200, markdown, {
        "content-disposition": contentDisposition,
      });
      return true;
    },
  };
}
