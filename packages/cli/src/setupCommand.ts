import os from "node:os";
import {
  ALL_HARNESS_IDS,
  type ApplyHarnessSetupResult,
  type HarnessAuditEntry,
  type HarnessAuditReport,
  type HarnessId,
  HarnessSetupValidationError,
  type HeadraceStore,
  applyHarnessSetup,
  auditHarnesses,
  isHarnessId,
  redactPotentialSecrets,
  resolveDefaultHeadraceBinPath,
  scrubSensitiveTelemetryText,
  validateSetupBinPath,
} from "@headrace/core";
import type { CliCommandHelpers, CliCommandIo, CliRuntimeDeps } from "./v09Commands.js";

const SETUP_USAGE = [
  "Usage:",
  "  headrace setup [--dry-run|--apply] [--harnesses all|antigravity,claude,codex,cursor,gemini]",
  "                 [--bin <path>] [--allow-live-swarms] [--allow-admin]",
  "                 [--include-claude-profiles] [--json]",
].join("\n");

export interface SetupCommandOptions {
  positionals: string[];
  flags: Record<string, string | boolean>;
  store: HeadraceStore;
  homeOverride?: string;
  /** Optional user home directory override for deterministic tests (defaults to env HOME / os.homedir()). */
  userHomeDir?: string;
  io: CliCommandIo;
  helpers: CliCommandHelpers;
  deps?: CliRuntimeDeps;
}

function parseHarnessesFlag(
  raw: string | boolean | undefined,
): { ok: true; harnesses?: HarnessId[] } | { ok: false; error: string } {
  if (raw === undefined) {
    return { ok: true, harnesses: undefined };
  }
  if (typeof raw !== "string" || !raw.trim()) {
    return {
      ok: false,
      error: `Flag '--harnesses' requires 'all' or a comma-separated list of: ${ALL_HARNESS_IDS.join(", ")}.`,
    };
  }
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === "all") {
    return { ok: true, harnesses: undefined };
  }

  const parts = trimmed
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) {
    return {
      ok: false,
      error: `Flag '--harnesses' requires 'all' or a comma-separated list of: ${ALL_HARNESS_IDS.join(", ")}.`,
    };
  }

  const parsed: HarnessId[] = [];
  for (const part of parts) {
    if (!isHarnessId(part)) {
      return {
        ok: false,
        error: `Unknown harness '${part}'. Allowed: all, ${ALL_HARNESS_IDS.join(", ")}.`,
      };
    }
    if (!parsed.includes(part)) {
      parsed.push(part);
    }
  }
  return { ok: true, harnesses: parsed };
}

function formatStatusLabel(status: string): string {
  switch (status) {
    case "configured_clean":
      return "clean";
    case "configured_with_secret_leak":
      return "SECRET LEAK";
    case "missing":
      return "missing";
    case "uninstalled":
      return "uninstalled";
    case "invalid_config":
      return "invalid";
    default:
      return status;
  }
}

function formatActionLabel(action: ApplyHarnessSetupResult["results"][number]["action"]): string {
  switch (action) {
    case "updated":
      return "updated";
    case "would_update":
      return "would_update";
    case "unchanged":
      return "unchanged";
    case "skipped_uninstalled":
      return "skipped";
    case "error":
      return "ERROR";
  }
}

function renderHumanSetupTable(params: {
  applyResult: ApplyHarnessSetupResult;
  auditBefore: HarnessAuditReport;
  auditAfter: HarnessAuditReport;
  desiredArgs: readonly string[];
}): string[] {
  const { applyResult, auditBefore, auditAfter, desiredArgs } = params;
  const lines: string[] = [];
  const modeBanner = applyResult.dryRun
    ? "DRY RUN — no files modified"
    : "APPLIED — zero-token stdio MCP config";
  lines.push(`HEADRACE CROSS-HARNESS MCP SETUP (${modeBanner})`);
  lines.push(`Binary: ${applyResult.binPath} | Args: ${desiredArgs.join(" ")}`);
  lines.push("─".repeat(108));
  lines.push(
    `${"HARNESS".padEnd(14)} ${"STATUS".padEnd(20)} ${"ACTION".padEnd(14)} ${"CONFIG PATH".padEnd(36)} DETAILS`,
  );

  const beforeByKey = new Map<string, HarnessAuditEntry>();
  for (const entry of auditBefore.entries) {
    beforeByKey.set(`${entry.harness}:${entry.displayPath}`, entry);
  }

  for (const row of applyResult.results) {
    const beforeEntry = beforeByKey.get(`${row.harness}:${row.displayPath}`);
    const statusText =
      row.statusBefore === row.statusAfter
        ? formatStatusLabel(row.statusAfter)
        : `${formatStatusLabel(row.statusBefore)} -> ${formatStatusLabel(row.statusAfter)}`;

    const details: string[] = [];
    if (beforeEntry && beforeEntry.secretReasons.length > 0) {
      details.push(`leaks=[${beforeEntry.secretReasons.join(",")}]`);
    }
    if (row.backupPath) {
      details.push("backup=0600");
    }
    if (row.error) {
      details.push(scrubSensitiveTelemetryText(redactPotentialSecrets(row.error)));
    }

    lines.push(
      `${row.harness.padEnd(14)} ${statusText.slice(0, 19).padEnd(20)} ${formatActionLabel(row.action).padEnd(14)} ${row.displayPath.slice(0, 35).padEnd(36)} ${details.join(" · ") || "—"}`,
    );
  }

  // Also surface any read-only secret leak warnings (e.g. ~/.claude/settings.json)
  const appliedKeys = new Set(applyResult.results.map((r) => `${r.harness}:${r.displayPath}`));
  const readOnlyWarnings = auditAfter.entries.filter(
    (e) =>
      !appliedKeys.has(`${e.harness}:${e.displayPath}`) &&
      e.status === "configured_with_secret_leak",
  );
  if (readOnlyWarnings.length > 0) {
    lines.push("");
    lines.push("Read-only advisories (not auto-modified):");
    for (const w of readOnlyWarnings) {
      lines.push(
        `  ! ${w.displayPath}: secret leak detected (${w.secretReasons.join(", ")}) — remove manually.`,
      );
    }
  }

  const s = auditAfter.summary;
  lines.push("");
  lines.push(
    `Summary: ${s.configured_clean} clean, ${s.configured_with_secret_leak} secret-leak, ${s.missing} missing, ${s.uninstalled} uninstalled, ${s.invalid_config} invalid.`,
  );

  if (applyResult.dryRun && applyResult.results.some((r) => r.action === "would_update")) {
    lines.push("Pass --apply to write zero-token MCP configs with 0600 .bak backups.");
  }

  return lines;
}

export async function runSetupCommand(options: SetupCommandOptions): Promise<number> {
  const { positionals, flags, io, deps } = options;

  if (flags.help === true) {
    io.stdout(SETUP_USAGE);
    return 0;
  }

  if (positionals.length > 0) {
    io.stderr(`Unexpected argument '${positionals[0]}'.\n${SETUP_USAGE}`);
    return 1;
  }

  const explicitDryRun = flags["dry-run"] === true;
  const explicitApply = flags.apply === true;
  if (explicitDryRun && explicitApply) {
    io.stderr("Flags '--dry-run' and '--apply' cannot be combined.");
    return 1;
  }
  const dryRun = !explicitApply;

  const harnessesRes = parseHarnessesFlag(flags.harnesses);
  if (!harnessesRes.ok) {
    io.stderr(harnessesRes.error);
    return 1;
  }

  const userHomeDir =
    options.userHomeDir ??
    deps?.watchEnv?.HOME ??
    deps?.mcpEnv?.HOME ??
    deps?.wrapEnv?.HOME ??
    os.homedir();

  let binPath: string;
  if (flags.bin !== undefined) {
    if (typeof flags.bin !== "string" || !flags.bin.trim()) {
      io.stderr("Flag '--bin' requires a non-empty executable path.");
      return 1;
    }
    try {
      binPath = validateSetupBinPath(flags.bin);
    } catch (err) {
      io.stderr(
        err instanceof HarnessSetupValidationError || err instanceof Error
          ? err.message
          : "Invalid '--bin' path.",
      );
      return 1;
    }
  } else {
    binPath = resolveDefaultHeadraceBinPath(userHomeDir);
  }

  const allowLiveSwarms = flags["allow-live-swarms"] === true;
  const allowAdmin = flags["allow-admin"] === true;
  const includeClaudeProfiles = flags["include-claude-profiles"] !== false;
  const asJson = flags.json === true;
  const nowMs = deps?.nowMs ? deps.nowMs() : Date.now();

  const desiredArgs = [
    "mcp",
    ...(allowLiveSwarms ? ["--allow-live-swarms"] : []),
    ...(allowAdmin ? ["--allow-admin"] : []),
  ];

  try {
    const auditBefore = auditHarnesses({
      homeDir: userHomeDir,
      harnesses: harnessesRes.harnesses,
      includeClaudeProfiles,
      nowMs,
    });

    const applyResult = applyHarnessSetup({
      homeDir: userHomeDir,
      harnesses: harnessesRes.harnesses,
      binPath,
      allowLiveSwarms,
      allowAdmin,
      includeClaudeProfiles,
      dryRun,
      nowMs,
    });

    const auditAfter = dryRun
      ? auditBefore
      : auditHarnesses({
          homeDir: userHomeDir,
          harnesses: harnessesRes.harnesses,
          includeClaudeProfiles,
          nowMs,
        });

    if (asJson) {
      io.stdout(
        JSON.stringify(
          {
            ...applyResult,
            audit: auditAfter,
            summary: auditAfter.summary,
          },
          null,
          2,
        ),
      );
    } else {
      for (const line of renderHumanSetupTable({
        applyResult,
        auditBefore,
        auditAfter,
        desiredArgs,
      })) {
        io.stdout(line);
      }
    }

    const hasError = applyResult.results.some((r) => r.action === "error");
    return hasError ? 1 : 0;
  } catch (err) {
    io.stderr(
      scrubSensitiveTelemetryText(
        redactPotentialSecrets(err instanceof Error ? err.message : String(err)),
      ),
    );
    return 1;
  }
}
