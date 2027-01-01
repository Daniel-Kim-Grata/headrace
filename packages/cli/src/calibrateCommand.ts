import {
  type ApplyCalibrationResult,
  type CalibrationReport,
  CalibrationValidationError,
  type HeadraceStore,
  type ResetCalibrationResult,
  type TaskClass,
  applyStoreCalibration,
  computeStoreCalibration,
  formatCalibrationTable,
  projectSafeCalibrationReport,
  redactLocalPathsInTelemetryText,
  redactPotentialSecrets,
  resetStoreCalibration,
  validateCalibrationFilter,
} from "@headrace/core";
import { resolveLocalGatewayBridgeTarget } from "./mcpStdio.js";
import type { CliCommandHelpers, CliCommandIo, CliRuntimeDeps } from "./v09Commands.js";

const MAX_GATEWAY_JSON_BYTES = 4 * 1024 * 1024;
const GATEWAY_REQUEST_TIMEOUT_MS = 10_000;

const CALIBRATE_USAGE = [
  "Usage:",
  "  headrace calibrate [show] [--min-samples <1..100>] [--days <1..365>] [--model <id>] [--class <tc>] [--gateway <url>] [--auth-token-file <path>] [--json]",
  "  headrace calibrate apply [--mode merge|replace] [--min-samples <1..100>] [--days <1..365>] [--model <id>] [--class <tc>] [--dry-run] [--gateway <url>] [--auth-token-file <path>] [--admin-token-file <path>] [--json]",
  "  headrace calibrate reset [--model <id>] [--class <tc>] [--min-samples <1..100>] [--days <1..365>] [--gateway <url>] [--auth-token-file <path>] [--admin-token-file <path>] [--json]",
].join("\n");

async function readBoundedText(res: Response, maxBytes: number): Promise<string> {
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

function parseFilterFlags(flags: Record<string, string | boolean>):
  | {
      ok: true;
      filter: {
        minSamples: number;
        windowDays: number;
        modelId?: string;
        taskClass?: TaskClass;
      };
    }
  | { ok: false; error: string } {
  if (flags["min-samples"] !== undefined && typeof flags["min-samples"] !== "string") {
    return { ok: false, error: "Flag '--min-samples' requires an integer between 1 and 100." };
  }
  if (flags.days !== undefined && typeof flags.days !== "string") {
    return { ok: false, error: "Flag '--days' requires an integer between 1 and 365." };
  }
  if (flags.model !== undefined && typeof flags.model !== "string") {
    return { ok: false, error: "Flag '--model' requires a valid model identifier." };
  }
  if (flags.class !== undefined && typeof flags.class !== "string") {
    return { ok: false, error: "Flag '--class' requires a valid task class." };
  }

  try {
    const filter = validateCalibrationFilter({
      ...(flags["min-samples"] !== undefined ? { minSamples: flags["min-samples"] } : {}),
      ...(flags.days !== undefined ? { windowDays: flags.days } : {}),
      ...(flags.model !== undefined ? { modelId: flags.model } : {}),
      ...(flags.class !== undefined ? { taskClass: flags.class } : {}),
    });
    return { ok: true, filter };
  } catch (err) {
    return {
      ok: false,
      error:
        err instanceof CalibrationValidationError || err instanceof Error
          ? err.message
          : "Invalid calibration filter.",
    };
  }
}

function parseModeFlag(
  raw: string | boolean | undefined,
  subcommand: "show" | "apply" | "reset",
): { ok: true; mode: "merge" | "replace" } | { ok: false; error: string } {
  if (raw === undefined) {
    return { ok: true, mode: "merge" };
  }
  if (subcommand !== "apply") {
    return { ok: false, error: "Flag '--mode' is only valid with 'headrace calibrate apply'." };
  }
  if (typeof raw !== "string") {
    return { ok: false, error: "Flag '--mode' requires 'merge' or 'replace'." };
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized === "merge" || normalized === "replace") {
    return { ok: true, mode: normalized };
  }
  return {
    ok: false,
    error: `Invalid '--mode' value '${raw}'. Expected 'merge' or 'replace'.`,
  };
}

function scrubMessage(text: string, tokens: Array<string | undefined>): string {
  let out = text;
  for (const tok of tokens) {
    if (tok) out = out.split(tok).join("[REDACTED]");
  }
  return redactLocalPathsInTelemetryText(redactPotentialSecrets(out));
}

/**
 * CLI command:
 * `headrace calibrate [show | apply [--mode merge|replace] [--dry-run] | reset]
 *                     [--min-samples <1..100>] [--days <1..365>] [--model <id>] [--class <tc>]
 *                     [--gateway <url>] [--auth-token-file <path>] [--admin-token-file <path>] [--home <dir>] [--json]`
 */
export async function runCalibrateCommand(params: {
  positionals: string[];
  flags: Record<string, string | boolean>;
  store: HeadraceStore;
  homeOverride?: string;
  io: CliCommandIo;
  helpers?: Partial<CliCommandHelpers>;
  deps?: CliRuntimeDeps;
}): Promise<number> {
  const { positionals, flags, store, homeOverride, io, helpers, deps } = params;
  const asJson = flags.json === true;
  const nowMs = deps?.nowMs ? deps.nowMs() : Date.now();

  if (flags.help === true) {
    io.stdout(CALIBRATE_USAGE);
    return 0;
  }

  const rawSub = positionals[0] ? positionals[0].trim().toLowerCase() : "show";
  if (rawSub !== "show" && rawSub !== "apply" && rawSub !== "reset") {
    io.stderr(`Unknown calibrate subcommand '${positionals[0]}'.\n${CALIBRATE_USAGE}`);
    return 1;
  }
  const subcommand: "show" | "apply" | "reset" = rawSub;

  if (positionals.length > 1) {
    io.stderr(`Unexpected arguments for 'calibrate ${subcommand}'.\n${CALIBRATE_USAGE}`);
    return 1;
  }

  const filterRes = parseFilterFlags(flags);
  if (!filterRes.ok) {
    io.stderr(filterRes.error);
    return 1;
  }
  const filter = filterRes.filter;

  const modeRes = parseModeFlag(flags.mode, subcommand);
  if (!modeRes.ok) {
    io.stderr(modeRes.error);
    return 1;
  }
  const mode = modeRes.mode;

  const dryRun = flags["dry-run"] === true;
  if (dryRun && subcommand !== "apply") {
    io.stderr("Flag '--dry-run' is only valid with 'headrace calibrate apply'.");
    return 1;
  }

  // Gateway bridge mode
  if (flags.gateway !== undefined) {
    if (typeof flags.gateway !== "string" || !flags.gateway.trim()) {
      io.stderr("Flag '--gateway' requires a valid URL.");
      return 1;
    }

    let authTokenFile: string | undefined;
    if (flags["auth-token-file"] !== undefined) {
      if (typeof flags["auth-token-file"] !== "string" || !flags["auth-token-file"].trim()) {
        io.stderr("Flag '--auth-token-file' requires a non-empty file path.");
        return 1;
      }
      authTokenFile = flags["auth-token-file"].trim();
    }

    let adminTokenFile: string | undefined;
    if (flags["admin-token-file"] !== undefined) {
      if (typeof flags["admin-token-file"] !== "string" || !flags["admin-token-file"].trim()) {
        io.stderr("Flag '--admin-token-file' requires a non-empty file path.");
        return 1;
      }
      adminTokenFile = flags["admin-token-file"].trim();
    }

    const plistDir =
      typeof flags["plist-dir"] === "string" && flags["plist-dir"].trim()
        ? flags["plist-dir"].trim()
        : undefined;

    const needsAdmin = subcommand === "apply" || subcommand === "reset";

    let target: ReturnType<typeof resolveLocalGatewayBridgeTarget>;
    try {
      target = resolveLocalGatewayBridgeTarget({
        gatewayUrl: flags.gateway.trim(),
        authTokenFile,
        adminTokenFile,
        allowAdmin: needsAdmin,
        headraceHome: homeOverride ?? store.homeDir,
        plistDir,
        env: deps?.watchEnv,
        readTokenFile: helpers?.readGatewayTokenFile,
      });
    } catch (err) {
      io.stderr(scrubMessage(err instanceof Error ? err.message : String(err), []));
      return 1;
    }

    const scrub = (text: string): string =>
      scrubMessage(text, [target.authToken, target.adminToken]);

    const fetchFn = deps?.fetch ?? fetch;
    const headers: Record<string, string> = {};
    if (target.authToken) {
      headers.authorization = `Bearer ${target.authToken}`;
    }
    if (needsAdmin && target.adminToken) {
      headers["x-headrace-admin-token"] = target.adminToken;
    }

    let endpoint: string;
    let method: "GET" | "POST" = "GET";
    let bodyObj: Record<string, unknown> | undefined;

    if (subcommand === "show") {
      const qs = new URLSearchParams();
      qs.set("minSamples", String(filter.minSamples));
      qs.set("windowDays", String(filter.windowDays));
      if (filter.modelId) qs.set("model", filter.modelId);
      if (filter.taskClass) qs.set("taskClass", filter.taskClass);
      endpoint = `${target.url}/api/calibration?${qs.toString()}`;
    } else if (subcommand === "apply") {
      method = "POST";
      endpoint = `${target.url}/api/calibration/apply`;
      headers["content-type"] = "application/json";
      bodyObj = {
        mode,
        dryRun,
        minSamples: filter.minSamples,
        windowDays: filter.windowDays,
        ...(filter.modelId ? { modelId: filter.modelId } : {}),
        ...(filter.taskClass ? { taskClass: filter.taskClass } : {}),
      };
    } else {
      method = "POST";
      endpoint = `${target.url}/api/calibration/reset`;
      headers["content-type"] = "application/json";
      bodyObj = {
        minSamples: filter.minSamples,
        windowDays: filter.windowDays,
        ...(filter.modelId ? { modelId: filter.modelId } : {}),
        ...(filter.taskClass ? { taskClass: filter.taskClass } : {}),
      };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), GATEWAY_REQUEST_TIMEOUT_MS);
    timer.unref();

    try {
      const res = await fetchFn(endpoint, {
        method,
        headers,
        ...(bodyObj !== undefined ? { body: JSON.stringify(bodyObj) } : {}),
        redirect: "error",
        signal: controller.signal,
      });
      const text = await readBoundedText(res, MAX_GATEWAY_JSON_BYTES);
      let parsed: Record<string, unknown> = {};
      if (text.trim()) {
        try {
          parsed = JSON.parse(text) as Record<string, unknown>;
        } catch {
          parsed = { error: text.slice(0, 200) };
        }
      }
      if (!res.ok) {
        const msg =
          typeof parsed.error === "string" ? parsed.error : `Gateway returned HTTP ${res.status}.`;
        io.stderr(scrub(msg));
        return 1;
      }

      if (asJson) {
        io.stdout(JSON.stringify(parsed, null, 2));
        return 0;
      }

      if (subcommand === "show") {
        io.stdout(formatCalibrationTable(parsed as unknown as CalibrationReport));
      } else if (subcommand === "apply") {
        const applyData = parsed as unknown as ApplyCalibrationResult;
        const prefix = applyData.dryRun ? "[dry-run] Would apply" : "Applied";
        io.stdout(
          `${prefix} empirical calibration (${applyData.mode}): ${applyData.appliedCount} pair(s), ${applyData.totalObservationsCount} total observation(s).`,
        );
        if (applyData.report) {
          io.stdout(formatCalibrationTable(applyData.report));
        }
      } else {
        const resetData = parsed as unknown as ResetCalibrationResult & {
          report?: CalibrationReport;
        };
        io.stdout(
          `Reset empirical calibration: removed ${resetData.removedCount} observation(s) (${resetData.remainingCount} remaining).`,
        );
        if (resetData.report) {
          io.stdout(formatCalibrationTable(resetData.report));
        }
      }
      return 0;
    } catch (err) {
      io.stderr(scrub(err instanceof Error ? err.message : String(err)));
      return 1;
    } finally {
      clearTimeout(timer);
    }
  }

  // Offline local store mode
  try {
    if (subcommand === "show") {
      const report = projectSafeCalibrationReport(
        computeStoreCalibration(store, {
          ...filter,
          nowMs,
        }),
      );
      if (asJson) {
        io.stdout(JSON.stringify(report, null, 2));
      } else {
        io.stdout(formatCalibrationTable(report));
      }
      return 0;
    }

    if (subcommand === "apply") {
      const result = await applyStoreCalibration(store, {
        ...filter,
        mode,
        dryRun,
        nowMs,
      });
      if (asJson) {
        io.stdout(JSON.stringify(result, null, 2));
      } else {
        const prefix = result.dryRun ? "[dry-run] Would apply" : "Applied";
        io.stdout(
          `${prefix} empirical calibration (${result.mode}): ${result.appliedCount} pair(s), ${result.totalObservationsCount} total observation(s).`,
        );
        io.stdout(formatCalibrationTable(result.report));
      }
      return 0;
    }

    const resetResult = await resetStoreCalibration(store, {
      ...(filter.modelId ? { modelId: filter.modelId } : {}),
      ...(filter.taskClass ? { taskClass: filter.taskClass } : {}),
      nowMs,
    });
    const refreshedReport = projectSafeCalibrationReport(
      computeStoreCalibration(store, {
        ...filter,
        nowMs,
      }),
    );

    if (asJson) {
      io.stdout(
        JSON.stringify(
          {
            ...resetResult,
            report: refreshedReport,
          },
          null,
          2,
        ),
      );
    } else {
      io.stdout(
        `Reset empirical calibration: removed ${resetResult.removedCount} observation(s) (${resetResult.remainingCount} remaining).`,
      );
      io.stdout(formatCalibrationTable(refreshedReport));
    }
    return 0;
  } catch (err) {
    io.stderr(scrubMessage(err instanceof Error ? err.message : String(err), []));
    return 1;
  }
}
