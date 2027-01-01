import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { validateUpstreamBaseUrl } from "@headrace/adapters";
import {
  type HeadraceStore,
  type ReplayDocument,
  assertSafeReplayId,
  buildArenaReplay,
  buildSwarmReplay,
  formatReplayMarkdown,
  formatReplayText,
  redactLocalPathsInTelemetryText,
  redactPotentialSecrets,
  scrubSensitiveTelemetryText,
} from "@headrace/core";
import { resolveLocalGatewayBridgeTarget } from "./mcpStdio.js";
import type { CliCommandHelpers, CliCommandIo, CliRuntimeDeps } from "./v09Commands.js";

const MAX_GATEWAY_REPLAY_BYTES = 8 * 1024 * 1024;
const VALID_REPLAY_TYPES = new Set<"swarm" | "arena">(["swarm", "arena"]);
const VALID_REPLAY_FORMATS = new Set<"text" | "md" | "json">(["text", "md", "json"]);

export interface ReplayCommandOptions {
  positionals: string[];
  flags: Record<string, string | boolean>;
  store: HeadraceStore;
  homeOverride?: string;
  io: CliCommandIo;
  helpers: CliCommandHelpers;
  deps?: CliRuntimeDeps;
}

function parseTimestampMs(raw: unknown): number {
  if (typeof raw !== "string" || !raw.trim()) return 0;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : 0;
}

async function readBoundedResponseText(res: Response, maxBytes: number): Promise<string> {
  if (!res.body) {
    const text = await res.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new Error(`Response body exceeded ${maxBytes}-byte limit.`);
    }
    return text;
  }
  const reader = res.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new Error(`Response body exceeded ${maxBytes}-byte limit.`);
        }
        chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
      }
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

function makeScrubber(
  tokens: Array<string | undefined>,
  homeDir: string,
): (text: string) => string {
  const active = tokens.filter((t): t is string => typeof t === "string" && t.length > 0);
  return (text: string): string => {
    let out = text;
    for (const tok of active) {
      out = out.split(tok).join("[REDACTED]");
    }
    return scrubSensitiveTelemetryText(
      redactPotentialSecrets(redactLocalPathsInTelemetryText(out, homeDir)),
    );
  };
}

function assertSafeDestinationPath(resolvedOut: string): void {
  let destStat: fs.Stats | null = null;
  try {
    destStat = fs.lstatSync(resolvedOut);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      throw err;
    }
  }
  if (destStat) {
    if (destStat.isSymbolicLink()) {
      throw new Error(`Refusing to write replay to symlinked path: ${resolvedOut}`);
    }
    if (destStat.isDirectory()) {
      throw new Error(`Refusing to write replay to directory path: ${resolvedOut}`);
    }
    if (destStat.isFIFO() || !destStat.isFile()) {
      throw new Error(
        `Refusing to write replay to non-regular file (FIFO/device/socket): ${resolvedOut}`,
      );
    }
  }
}

function assertSafeParentDir(parentDir: string): void {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(parentDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      // Walk up to verify nearest existing ancestor is not a symlink or non-directory.
      let probe = path.dirname(parentDir);
      while (probe && probe !== path.dirname(probe)) {
        try {
          const ancestorStat = fs.lstatSync(probe);
          if (ancestorStat.isSymbolicLink()) {
            throw new Error(`Refusing to write under symlinked ancestor directory: ${probe}`);
          }
          if (!ancestorStat.isDirectory()) {
            throw new Error(`Output parent ancestor is not a directory: ${probe}`);
          }
          break;
        } catch (ancErr) {
          if ((ancErr as NodeJS.ErrnoException).code === "ENOENT") {
            probe = path.dirname(probe);
            continue;
          }
          throw ancErr;
        }
      }
      throw new Error(`Output parent directory does not exist: ${parentDir}`);
    }
    throw err;
  }

  if (stat.isSymbolicLink()) {
    throw new Error(`Refusing to write inside symlinked parent directory: ${parentDir}`);
  }
  if (stat.isFIFO() || !stat.isDirectory()) {
    throw new Error(`Output parent path is not a regular directory: ${parentDir}`);
  }
}

/**
 * Crash-safe atomic output writer with 0600 permissions, O_EXCL|O_NOFOLLOW, fchmodSync,
 * fsyncSync, renameSync, and strict refusal of symlinks, directories, and FIFOs.
 */
function writeReplayOutputAtomic(rawOutPath: string, content: string): string {
  const resolvedOut = path.resolve(rawOutPath);
  const parentDir = path.dirname(resolvedOut);
  assertSafeParentDir(parentDir);
  assertSafeDestinationPath(resolvedOut);

  const tmpPath = path.join(parentDir, `.headrace-replay.tmp.${process.pid}.${randomUUID()}`);
  const flags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    fs.constants.O_EXCL |
    (fs.constants.O_NOFOLLOW ?? 0);

  let fd: number | undefined;
  try {
    fd = fs.openSync(tmpPath, flags, 0o600);
    try {
      fs.fchmodSync(fd, 0o600);
    } catch {
      // Ignore on filesystems without POSIX fchmod.
    }
    const buf = Buffer.from(content, "utf8");
    let offset = 0;
    while (offset < buf.byteLength) {
      const written = fs.writeSync(fd, buf, offset, buf.byteLength - offset);
      if (written <= 0) break;
      offset += written;
    }
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;

    // Re-check destination immediately before atomic publish.
    assertSafeParentDir(parentDir);
    assertSafeDestinationPath(resolvedOut);
    fs.renameSync(tmpPath, resolvedOut);
    return resolvedOut;
  } catch (err) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close error during cleanup.
      }
    }
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup error if temp file was never created.
    }
    throw err;
  }
}

function formatDocumentOutput(doc: ReplayDocument, format: "text" | "md" | "json"): string {
  if (format === "md") return formatReplayMarkdown(doc);
  if (format === "json") return `${JSON.stringify(doc, null, 2)}\n`;
  return formatReplayText(doc);
}

/**
 * Executes `headrace replay [<id>|--latest] [--type swarm|arena] [--format text|md|json] [--out <file>] [--gateway <url>]`.
 */
export async function runReplayCommand(options: ReplayCommandOptions): Promise<number> {
  const { positionals, flags, store, homeOverride, io, helpers, deps } = options;
  const userHomeDir = deps?.watchEnv?.HOME || os.homedir();
  const useLatest = flags.latest === true;
  const asJsonFlag = flags.json === true;
  const rawId = positionals[0]?.trim() || "";

  if (rawId && useLatest) {
    io.stderr("Cannot combine an explicit run ID with '--latest'.");
    return 1;
  }
  if (!rawId && !useLatest) {
    io.stderr(
      "Usage: headrace replay [<id>|--latest] [--type swarm|arena] [--format text|md|json] [--out <file>] [--gateway <url>]",
    );
    return 1;
  }

  let safeId = "";
  if (rawId) {
    try {
      safeId = assertSafeReplayId(rawId, "replay ID");
    } catch (err) {
      io.stderr(err instanceof Error ? err.message : "Invalid replay ID.");
      return 1;
    }
  }

  let typeFilter: "swarm" | "arena" | undefined;
  if (flags.type !== undefined) {
    if (
      typeof flags.type !== "string" ||
      !VALID_REPLAY_TYPES.has(flags.type as "swarm" | "arena")
    ) {
      io.stderr("Flag '--type' must be 'swarm' or 'arena'.");
      return 1;
    }
    typeFilter = flags.type as "swarm" | "arena";
  }

  let format: "text" | "md" | "json";
  if (flags.format !== undefined) {
    if (
      typeof flags.format !== "string" ||
      !VALID_REPLAY_FORMATS.has(flags.format as "text" | "md" | "json")
    ) {
      io.stderr("Flag '--format' must be 'text', 'md', or 'json'.");
      return 1;
    }
    format = flags.format as "text" | "md" | "json";
  } else {
    format = asJsonFlag ? "json" : "text";
  }

  let outFilePath: string | undefined;
  if (flags.out !== undefined) {
    if (typeof flags.out !== "string" || !flags.out.trim()) {
      io.stderr("Flag '--out' requires a non-empty file path.");
      return 1;
    }
    outFilePath = flags.out.trim();
  }

  const emitResult = (payload: string, meta: { kind: "swarm" | "arena"; id: string }): number => {
    if (outFilePath) {
      try {
        const writtenPath = writeReplayOutputAtomic(outFilePath, payload);
        if (asJsonFlag) {
          io.stdout(
            JSON.stringify(
              {
                exported: writtenPath,
                kind: meta.kind,
                id: meta.id,
                format,
                bytes: Buffer.byteLength(payload, "utf8"),
              },
              null,
              2,
            ),
          );
        } else {
          io.stdout(`Exported ${meta.kind} replay '${meta.id}' (${format}) to ${writtenPath}`);
        }
        return 0;
      } catch (err) {
        io.stderr(err instanceof Error ? err.message : String(err));
        return 1;
      }
    }
    io.stdout(payload.endsWith("\n") ? payload.slice(0, -1) : payload);
    return 0;
  };

  // Remote / Loopback Gateway Mode (`--gateway <url>`)
  if (flags.gateway !== undefined) {
    if (typeof flags.gateway !== "string" || !flags.gateway.trim()) {
      io.stderr("Flag '--gateway' requires a valid loopback HTTP or HTTPS URL.");
      return 1;
    }
    const rawGatewayUrl = flags.gateway.trim();
    try {
      validateUpstreamBaseUrl(rawGatewayUrl);
    } catch (err) {
      io.stderr(err instanceof Error ? err.message : "Invalid '--gateway' URL.");
      return 1;
    }

    const authTokenFile =
      typeof flags["auth-token-file"] === "string" ? flags["auth-token-file"].trim() : undefined;
    const plistDir =
      typeof flags["plist-dir"] === "string" && flags["plist-dir"].trim()
        ? flags["plist-dir"].trim()
        : undefined;

    let target: ReturnType<typeof resolveLocalGatewayBridgeTarget>;
    try {
      target = resolveLocalGatewayBridgeTarget({
        gatewayUrl: rawGatewayUrl,
        authTokenFile,
        allowAdmin: false,
        headraceHome: homeOverride ?? store.homeDir,
        plistDir,
        env: deps?.watchEnv,
        readTokenFile: helpers.readGatewayTokenFile,
      });
    } catch (err) {
      io.stderr(
        scrubSensitiveTelemetryText(
          redactPotentialSecrets(err instanceof Error ? err.message : String(err)),
        ),
      );
      return 1;
    }

    const scrub = makeScrubber([target.authToken], userHomeDir);
    const fetchFn = deps?.fetch ?? fetch;
    const headers: Record<string, string> = {};
    if (target.authToken) {
      headers.authorization = `Bearer ${target.authToken}`;
    }

    const fetchExport = async (
      kind: "swarm" | "arena",
      runId: string,
      apiFormat: "md" | "json",
    ): Promise<{ ok: true; text: string } | { ok: false; status: number; error: string }> => {
      const base = kind === "swarm" ? "/api/swarms/" : "/api/arena/";
      const res = await fetchFn(
        `${target.url}${base}${encodeURIComponent(runId)}/export?format=${apiFormat}`,
        {
          method: "GET",
          headers,
          redirect: "error",
          signal: io.signal,
        },
      );
      const bodyText = await readBoundedResponseText(res, MAX_GATEWAY_REPLAY_BYTES);
      if (!res.ok) {
        let errMsg = `Gateway returned HTTP ${res.status}.`;
        try {
          const parsed = JSON.parse(bodyText) as { error?: unknown };
          if (typeof parsed.error === "string") errMsg = parsed.error;
        } catch {
          // Non-JSON error body.
        }
        return { ok: false, status: res.status, error: scrub(errMsg) };
      }
      return { ok: true, text: bodyText };
    };

    try {
      let resolvedKind: "swarm" | "arena" | undefined = typeFilter;
      let resolvedId = safeId;

      if (useLatest) {
        const candidates: Array<{ kind: "swarm" | "arena"; id: string; ts: number }> = [];
        if (!typeFilter || typeFilter === "swarm") {
          const swRes = await fetchFn(`${target.url}/api/swarms?limit=50`, {
            method: "GET",
            headers,
            redirect: "error",
            signal: io.signal,
          });
          const swText = await readBoundedResponseText(swRes, MAX_GATEWAY_REPLAY_BYTES);
          if (!swRes.ok) {
            let errMsg = `Gateway returned HTTP ${swRes.status} listing swarms.`;
            try {
              const parsed = JSON.parse(swText) as { error?: unknown };
              if (typeof parsed.error === "string") errMsg = parsed.error;
            } catch {}
            io.stderr(scrub(errMsg));
            return 1;
          }
          const parsed = swText.trim()
            ? (JSON.parse(swText) as {
                swarms?: Array<{
                  swarmId?: string;
                  completedAt?: string;
                  updatedAt?: string;
                  createdAt?: string;
                }>;
              })
            : {};
          for (const sw of parsed.swarms ?? []) {
            if (typeof sw.swarmId === "string" && sw.swarmId.trim()) {
              candidates.push({
                kind: "swarm",
                id: sw.swarmId.trim(),
                ts: Math.max(
                  parseTimestampMs(sw.completedAt),
                  parseTimestampMs(sw.updatedAt),
                  parseTimestampMs(sw.createdAt),
                ),
              });
            }
          }
        }

        if (!typeFilter || typeFilter === "arena") {
          const arRes = await fetchFn(`${target.url}/api/arena?limit=50`, {
            method: "GET",
            headers,
            redirect: "error",
            signal: io.signal,
          });
          const arText = await readBoundedResponseText(arRes, MAX_GATEWAY_REPLAY_BYTES);
          if (!arRes.ok) {
            let errMsg = `Gateway returned HTTP ${arRes.status} listing arenas.`;
            try {
              const parsed = JSON.parse(arText) as { error?: unknown };
              if (typeof parsed.error === "string") errMsg = parsed.error;
            } catch {}
            io.stderr(scrub(errMsg));
            return 1;
          }
          const parsed = arText.trim()
            ? (JSON.parse(arText) as {
                runs?: Array<{
                  arenaId?: string;
                  completedAt?: string;
                  createdAt?: string;
                }>;
              })
            : {};
          for (const run of parsed.runs ?? []) {
            if (typeof run.arenaId === "string" && run.arenaId.trim()) {
              candidates.push({
                kind: "arena",
                id: run.arenaId.trim(),
                ts: Math.max(parseTimestampMs(run.completedAt), parseTimestampMs(run.createdAt)),
              });
            }
          }
        }

        if (candidates.length === 0) {
          io.stderr(
            typeFilter
              ? `No ${typeFilter} runs found on gateway.`
              : "No swarm or arena runs found on gateway.",
          );
          return 1;
        }
        candidates.sort(
          (a, b) => b.ts - a.ts || a.kind.localeCompare(b.kind) || a.id.localeCompare(b.id),
        );
        const newest = candidates[0];
        if (!newest) {
          io.stderr("No runs found on gateway.");
          return 1;
        }
        resolvedKind = newest.kind;
        resolvedId = assertSafeReplayId(newest.id, `${newest.kind} ID`);
      }

      const apiFormat: "md" | "json" = format === "md" ? "md" : "json";

      if (resolvedKind) {
        const fetched = await fetchExport(resolvedKind, resolvedId, apiFormat);
        if (!fetched.ok) {
          io.stderr(fetched.error);
          return 1;
        }
        const payload =
          format === "md"
            ? fetched.text
            : formatDocumentOutput(JSON.parse(fetched.text) as ReplayDocument, format);
        return emitResult(payload, { kind: resolvedKind, id: resolvedId });
      }

      // Auto-detect swarm vs arena on gateway
      const order: Array<"swarm" | "arena"> = resolvedId.startsWith("arena-")
        ? ["arena", "swarm"]
        : ["swarm", "arena"];
      let lastError = `Run '${resolvedId}' not found on gateway.`;
      for (const candidateKind of order) {
        const fetched = await fetchExport(candidateKind, resolvedId, apiFormat);
        if (fetched.ok) {
          const payload =
            format === "md"
              ? fetched.text
              : formatDocumentOutput(JSON.parse(fetched.text) as ReplayDocument, format);
          return emitResult(payload, { kind: candidateKind, id: resolvedId });
        }
        lastError = fetched.error;
        if (fetched.status !== 404) {
          io.stderr(fetched.error);
          return 1;
        }
      }
      io.stderr(lastError);
      return 1;
    } catch (err) {
      io.stderr(scrub(err instanceof Error ? err.message : String(err)));
      return 1;
    }
  }

  // Local Store Mode
  try {
    let doc: ReplayDocument | null = null;

    if (useLatest) {
      const candidates: Array<{
        kind: "swarm" | "arena";
        id: string;
        ts: number;
        build: () => ReplayDocument;
      }> = [];

      if (!typeFilter || typeFilter === "swarm") {
        for (const sw of store.listSwarmRuns(50)) {
          candidates.push({
            kind: "swarm",
            id: sw.swarmId,
            ts: Math.max(
              parseTimestampMs(sw.completedAt),
              parseTimestampMs(sw.updatedAt),
              parseTimestampMs(sw.createdAt),
            ),
            build: () => buildSwarmReplay(sw, { homeDir: userHomeDir }),
          });
        }
      }

      if (!typeFilter || typeFilter === "arena") {
        for (const ar of store.listArenaRuns(50)) {
          candidates.push({
            kind: "arena",
            id: ar.arenaId,
            ts: Math.max(parseTimestampMs(ar.completedAt), parseTimestampMs(ar.createdAt)),
            build: () => buildArenaReplay(ar, { homeDir: userHomeDir }),
          });
        }
      }

      if (candidates.length === 0) {
        io.stderr(
          typeFilter
            ? `No persisted ${typeFilter} runs found.`
            : "No persisted swarm or arena runs found.",
        );
        return 1;
      }

      candidates.sort(
        (a, b) => b.ts - a.ts || a.kind.localeCompare(b.kind) || a.id.localeCompare(b.id),
      );
      doc = candidates[0]?.build() ?? null;
    } else if (typeFilter === "swarm") {
      const sw = store.loadSwarmRun(safeId);
      if (sw) doc = buildSwarmReplay(sw, { homeDir: userHomeDir });
    } else if (typeFilter === "arena") {
      const ar = store.loadArenaRun(safeId);
      if (ar) doc = buildArenaReplay(ar, { homeDir: userHomeDir });
    } else {
      // Auto-detect swarm vs arena
      const tryArenaFirst = safeId.startsWith("arena-");
      if (tryArenaFirst) {
        const ar = store.loadArenaRun(safeId);
        if (ar) {
          doc = buildArenaReplay(ar, { homeDir: userHomeDir });
        } else {
          const sw = store.loadSwarmRun(safeId);
          if (sw) doc = buildSwarmReplay(sw, { homeDir: userHomeDir });
        }
      } else {
        const sw = store.loadSwarmRun(safeId);
        if (sw) {
          doc = buildSwarmReplay(sw, { homeDir: userHomeDir });
        } else {
          const ar = store.loadArenaRun(safeId);
          if (ar) doc = buildArenaReplay(ar, { homeDir: userHomeDir });
        }
      }
    }

    if (!doc) {
      io.stderr(
        typeFilter
          ? `${typeFilter === "swarm" ? "Swarm" : "Arena"} '${safeId}' not found.`
          : `Replay run '${safeId}' not found.`,
      );
      return 1;
    }

    const payload = formatDocumentOutput(doc, format);
    return emitResult(payload, { kind: doc.kind, id: doc.id });
  } catch (err) {
    io.stderr(
      scrubSensitiveTelemetryText(
        redactPotentialSecrets(
          redactLocalPathsInTelemetryText(
            err instanceof Error ? err.message : String(err),
            userHomeDir,
          ),
        ),
      ),
    );
    return 1;
  }
}
