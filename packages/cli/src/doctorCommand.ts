import os from "node:os";
import path from "node:path";
import {
  type DiagnosticFinding,
  type HarnessAuditStatus,
  type HarnessId,
  type HeadraceStore,
  type SafeGuardrailsHealthCheck,
  type SafeHarnessAuditReport,
  type SafeLaunchAgentCheck,
  type SafeVaultPermissionsCheck,
  applyHarnessSetup,
  auditHarnesses,
  collectDiagnosticFindings,
  inspectGuardrailsHealth,
  inspectLaunchAgentPlist,
  inspectVaultPermissions,
  projectSafeHarnessAudit,
  redactPotentialSecrets,
  resolveDefaultHeadraceBinPath,
  scrubSensitiveTelemetryText,
  validateSetupBinPath,
} from "@headrace/core";
import { evaluateHostHeadroom, probeHostHeadroom } from "@headrace/sandboxes";
import {
  type CliCommandHelpers,
  type CliCommandIo,
  type CliRuntimeDeps,
  collectDoctorExtras,
} from "./v09Commands.js";

const DOCTOR_USAGE = [
  "Usage:",
  "  headrace doctor [--fix] [--dry-run] [--allow-live-swarms]",
  "                  [--ollama-url <url>] [--plist-dir <dir>] [--home <dir>] [--json]",
].join("\n");

export interface DoctorCommandOptions {
  positionals: string[];
  flags: Record<string, string | boolean>;
  store: HeadraceStore;
  homeOverride?: string;
  nowMs: number;
  io: CliCommandIo;
  helpers: CliCommandHelpers;
  deps?: CliRuntimeDeps;
}

export interface DoctorFixHarnessRow {
  harness: HarnessId;
  displayPath: string;
  action: "would_update" | "updated" | "unchanged" | "skipped_uninstalled" | "error";
  backupCreated: boolean;
  statusBefore: HarnessAuditStatus;
  statusAfter: HarnessAuditStatus;
  error?: string;
}

export interface DoctorFixResult {
  dryRun: boolean;
  appliedAt: string;
  harnessesTargeted: HarnessId[];
  results: DoctorFixHarnessRow[];
  updatedCount: number;
  wouldUpdateCount: number;
  unchangedCount: number;
  errorCount: number;
  advisories: string[];
}

function resolveRepairBinPath(
  globalBinary: { found: boolean; path?: string },
  userHomeDir: string,
): string {
  if (globalBinary.found && typeof globalBinary.path === "string" && globalBinary.path.trim()) {
    try {
      return validateSetupBinPath(globalBinary.path);
    } catch {
      // Fall back to default local/PATH lookup.
    }
  }
  return resolveDefaultHeadraceBinPath(userHomeDir);
}

function buildFixAdvisories(params: {
  launchAgentNode: SafeLaunchAgentCheck;
  vault: SafeVaultPermissionsCheck;
  guardrails: SafeGuardrailsHealthCheck;
  harnessAudit: SafeHarnessAuditReport;
}): string[] {
  const advisories: string[] = [];

  if (params.launchAgentNode.needsReinstall) {
    advisories.push(
      `LaunchAgent requires reinstall (${params.launchAgentNode.nodePathStatus}): run 'headrace daemon install --require-auth'.`,
    );
  }

  if (!params.vault.ok) {
    const symlinkLabels = params.vault.entries
      .filter((e) => e.symlinkUnsafe || e.nonRegular)
      .map((e) => e.label);
    if (symlinkLabels.length > 0) {
      advisories.push(
        `Vault contains unsafe symlink or non-regular entries (${symlinkLabels.join(", ")}); remove and recreate manually.`,
      );
    }
    const permissiveLabels = params.vault.entries
      .filter((e) => e.tooPermissive)
      .map((e) => (e.modeOctal ? `${e.label} (${e.modeOctal})` : e.label));
    if (permissiveLabels.length > 0) {
      advisories.push(
        `Vault permissions too permissive (${permissiveLabels.join(", ")}); run chmod 700 on directories and chmod 600 on state/token files.`,
      );
    }
  }

  if (
    params.guardrails.status === "invalid_config" ||
    params.guardrails.status === "symlink_unsafe"
  ) {
    advisories.push(
      `Guardrails config requires repair (${params.guardrails.status}); run 'headrace guardrails reset'.`,
    );
  }

  for (const entry of params.harnessAudit.entries) {
    if (
      entry.profileLabel === "settings-readonly" &&
      entry.status === "configured_with_secret_leak"
    ) {
      advisories.push(
        `Read-only config ${entry.displayPath} contains inline secrets (${entry.secretReasons.join(", ")}); remove manually.`,
      );
    } else if (entry.status === "invalid_config") {
      advisories.push(
        `Invalid harness config ${entry.displayPath} was skipped (${entry.error ?? "malformed config"}); inspect and repair manually.`,
      );
    }
  }

  return advisories;
}

export async function runDoctorCommand(options: DoctorCommandOptions): Promise<number> {
  const { flags, store, homeOverride, nowMs, io, deps } = options;
  if (flags.help === true) {
    io.stdout(DOCTOR_USAGE);
    return 0;
  }
  const asJson = flags.json === true;
  const wantsFix = flags.fix === true;
  const isDryRunFlag = flags["dry-run"] === true;
  const allowLiveSwarms = flags["allow-live-swarms"] === true;
  const runFixFlow = wantsFix || isDryRunFlag;
  const effectiveDryRun = !wantsFix || isDryRunFlag;
  const plistDir = typeof flags["plist-dir"] === "string" ? flags["plist-dir"] : undefined;
  const ollamaUrl = typeof flags["ollama-url"] === "string" ? flags["ollama-url"] : undefined;
  const userHomeDir =
    deps?.watchEnv?.HOME ?? deps?.mcpEnv?.HOME ?? deps?.wrapEnv?.HOME ?? os.homedir();
  const platform = deps?.platform ?? deps?.daemon?.platform ?? process.platform;

  const extras = await collectDoctorExtras({
    homeOverride,
    plistDir,
    ollamaUrl,
    deps,
  });
  const caps = extras.caps;
  const headroom = probeHostHeadroom(store.homeDir, nowMs);
  const { diskPath: _omittedDiskPath, ...safeHeadroomSnap } = headroom;
  const headroomEval = evaluateHostHeadroom(safeHeadroomSnap);

  const launchAgentNode = inspectLaunchAgentPlist({
    plistDir,
    homeDir: userHomeDir,
    platform,
  });
  const guardrails = inspectGuardrailsHealth(store);
  const vault = inspectVaultPermissions(store);

  const rawAuditBefore = auditHarnesses({
    homeDir: userHomeDir,
    includeClaudeProfiles: true,
    nowMs,
  });

  let rawAuditAfter = rawAuditBefore;
  let fixResult: DoctorFixResult | undefined;

  if (runFixFlow) {
    // Target ONLY the exact writable config files needing repair (missing or secret-leaking)
    // so already-clean sibling profiles and invalid_config files remain completely untouched.
    const harnessesToRepair: HarnessId[] = [];
    const failingConfigPaths: string[] = [];
    const seenConfigPaths = new Set<string>();
    for (const entry of rawAuditBefore.entries) {
      if (entry.profileLabel === "settings-readonly") continue;
      if (entry.status === "missing" || entry.status === "configured_with_secret_leak") {
        if (!harnessesToRepair.includes(entry.harness)) {
          harnessesToRepair.push(entry.harness);
        }
        const normalizedPath = path.resolve(entry.absolutePath);
        if (!seenConfigPaths.has(normalizedPath)) {
          seenConfigPaths.add(normalizedPath);
          failingConfigPaths.push(normalizedPath);
        }
      }
    }

    const results: DoctorFixHarnessRow[] = [];
    if (harnessesToRepair.length > 0 && failingConfigPaths.length > 0) {
      const binPath = resolveRepairBinPath(extras.globalBinary, userHomeDir);
      const applyRes = applyHarnessSetup({
        homeDir: userHomeDir,
        harnesses: harnessesToRepair,
        targetPaths: failingConfigPaths,
        binPath,
        allowLiveSwarms,
        includeClaudeProfiles: true,
        dryRun: effectiveDryRun,
        nowMs,
      });
      for (const r of applyRes.results) {
        results.push({
          harness: r.harness,
          displayPath: r.displayPath,
          action: r.action,
          backupCreated: Boolean(r.backupPath),
          statusBefore: r.statusBefore,
          statusAfter: r.statusAfter,
          ...(r.error
            ? { error: scrubSensitiveTelemetryText(redactPotentialSecrets(r.error)) }
            : {}),
        });
      }
      if (!effectiveDryRun) {
        rawAuditAfter = auditHarnesses({
          homeDir: userHomeDir,
          includeClaudeProfiles: true,
          nowMs,
        });
      }
    }

    const safeAuditAfterForAdvisories = projectSafeHarnessAudit(rawAuditAfter);
    const advisories = buildFixAdvisories({
      launchAgentNode,
      vault,
      guardrails,
      harnessAudit: safeAuditAfterForAdvisories,
    });

    fixResult = {
      dryRun: effectiveDryRun,
      appliedAt: new Date(nowMs).toISOString(),
      harnessesTargeted: harnessesToRepair,
      results,
      updatedCount: results.filter((r) => r.action === "updated").length,
      wouldUpdateCount: results.filter((r) => r.action === "would_update").length,
      unchangedCount: results.filter((r) => r.action === "unchanged").length,
      errorCount: results.filter((r) => r.action === "error").length,
      advisories,
    };
  }

  const harnessAudit = projectSafeHarnessAudit(rawAuditAfter);
  const usedMemoryPercent = Number.isFinite(safeHeadroomSnap.memoryFreePercent)
    ? Math.max(0, Math.min(100, Math.round((100 - safeHeadroomSnap.memoryFreePercent) * 10) / 10))
    : 0;
  const findings: DiagnosticFinding[] = collectDiagnosticFindings({
    guardrails: { health: guardrails },
    harnessAudit,
    launchAgent: launchAgentNode,
    vault,
    hostHeadroom: {
      platform: safeHeadroomSnap.platform,
      arch: caps.arch,
      cpuCount: safeHeadroomSnap.cpuCount,
      loadAvg1m: safeHeadroomSnap.loadAvg1m,
      totalMemoryMb: safeHeadroomSnap.totalMemMb,
      freeMemoryMb: safeHeadroomSnap.freeMemMb,
      usedMemoryPercent,
      ...(safeHeadroomSnap.freeDiskGb !== undefined
        ? { freeDiskGb: safeHeadroomSnap.freeDiskGb }
        : {}),
      ...(safeHeadroomSnap.swapUsedPercent !== undefined
        ? { swapUsedPercent: safeHeadroomSnap.swapUsedPercent }
        : {}),
      admitted: headroomEval.admitted,
      reasons: [...headroomEval.reasons],
    },
  });

  if (asJson) {
    io.stdout(
      JSON.stringify(
        {
          ...caps,
          headroom,
          ollama: extras.ollama,
          globalBinary: extras.globalBinary,
          launchAgent: extras.launchAgent,
          launchAgentNode,
          harnessAudit,
          guardrails,
          vault,
          findings,
          ...(fixResult ? { fix: fixResult } : {}),
        },
        null,
        2,
      ),
    );
    return fixResult && fixResult.errorCount > 0 ? 1 : 0;
  }

  io.stdout(`Headrace Host Doctor (${caps.platform}/${caps.arch}, Node ${caps.nodeVersion})`);
  io.stdout(`Supported Sandbox Tiers: ${caps.supportedTiers.join(", ")}`);
  const swapNote =
    headroom.swapTotalMb !== undefined && headroom.swapUsedPercent !== undefined
      ? `, swap ${headroom.swapUsedMb}/${headroom.swapTotalMb} MiB (${headroom.swapUsedPercent}%)`
      : "";
  const diskNote =
    headroom.freeDiskGb !== undefined ? `, free disk ${headroom.freeDiskGb} GiB` : "";
  io.stdout(
    `Host Headroom: ${headroom.memoryFreePercent}% mem free (${headroom.freeMemMb}/${headroom.totalMemMb} MiB)${swapNote}${diskNote}, 1m load ${headroom.loadAvg1m}/${headroom.cpuCount} CPUs`,
  );
  io.stdout("Runtimes:");
  for (const [k, v] of Object.entries(caps.runtimes)) {
    io.stdout(`  ${v ? "✓" : "·"} ${k}`);
  }
  io.stdout("Provider CLIs:");
  for (const [k, v] of Object.entries(caps.clis)) {
    io.stdout(`  ${v ? "✓" : "·"} ${k}`);
  }
  io.stdout(
    `Ollama Daemon: ${
      extras.ollama.reachable
        ? `✓ ONLINE at ${extras.ollama.baseUrl} (${extras.ollama.installedModels} model(s), ${extras.ollama.loadedModels} in VRAM)`
        : `· OFFLINE at ${extras.ollama.baseUrl}${extras.ollama.error ? ` (${extras.ollama.error})` : ""}`
    }`,
  );
  io.stdout(
    `Global CLI:    ${
      extras.globalBinary.found
        ? `✓ headrace on PATH (${extras.globalBinary.path})`
        : "· headrace not found on PATH"
    }`,
  );
  const la = extras.launchAgent;
  io.stdout(
    `LaunchAgent:   ${
      la.running
        ? `✓ ${la.label} running${la.pid ? ` (PID ${la.pid})` : ""}${la.healthReachable ? ", gateway healthy" : ", gateway unreachable"}`
        : la.plistInstalled
          ? `· ${la.label} installed (${la.loaded ? "loaded, not running" : "not loaded"})`
          : `· ${la.label} not installed`
    }`,
  );

  // Pillar 3 diagnostic summaries
  const nodeGlyph =
    launchAgentNode.nodePathStatus === "stable"
      ? "✓"
      : launchAgentNode.nodePathStatus === "not_installed"
        ? "·"
        : launchAgentNode.plistSymlinkUnsafe || launchAgentNode.nodePathStatus === "missing_binary"
          ? "✗"
          : "!";
  io.stdout(
    `LaunchAgent Node: ${nodeGlyph} ${launchAgentNode.nodePathStatus}${launchAgentNode.needsReinstall ? " (reinstall recommended)" : ""}`,
  );

  const hs = harnessAudit.summary;
  const harnessNeedsAttention =
    hs.configured_with_secret_leak > 0 || hs.missing > 0 || hs.invalid_config > 0;
  io.stdout(
    `Harness MCP:   ${harnessNeedsAttention ? "!" : "✓"} ${hs.configured_clean} clean, ${hs.configured_with_secret_leak} secret-leak, ${hs.missing} missing, ${hs.invalid_config} invalid (${hs.uninstalled} uninstalled)`,
  );

  const grGlyph =
    guardrails.status === "valid" ? "✓" : guardrails.status === "unconfigured" ? "·" : "✗";
  io.stdout(
    `Guardrails:    ${grGlyph} ${guardrails.status}${guardrails.status === "valid" ? ` (${guardrails.enabled ? "enabled" : "disabled"})` : ""}${guardrails.error ? ` — ${guardrails.error}` : ""}`,
  );

  io.stdout(
    `Vault Perms:   ${vault.ok ? "✓ ok" : `! ${vault.issueCount} issue(s)`} (${vault.checkedCount} checked)`,
  );

  if (findings.length > 0) {
    io.stdout(`Findings (${findings.length}):`);
    for (const f of findings) {
      io.stdout(`  [${f.severity.toUpperCase()}] ${f.code}: ${f.summary}`);
      if (f.remediation) {
        io.stdout(`         -> ${f.remediation}`);
      }
    }
  }

  if (fixResult) {
    const modeLabel = fixResult.dryRun ? "DRY RUN — no files modified" : "APPLIED";
    io.stdout(`Doctor Auto-Fix (${modeLabel}):`);
    if (fixResult.results.length === 0) {
      io.stdout("  ✓ No harness MCP repairs needed.");
    } else {
      for (const row of fixResult.results) {
        const backupNote = row.backupCreated ? ", backup=0600" : "";
        const errNote = row.error ? ` (${row.error})` : "";
        io.stdout(
          `  • ${row.harness} (${row.displayPath}): ${row.statusBefore} -> ${row.statusAfter} [${row.action}${backupNote}]${errNote}`,
        );
      }
    }
    if (fixResult.advisories.length > 0) {
      io.stdout("Advisories (manual action required):");
      for (const adv of fixResult.advisories) {
        io.stdout(`  ! ${adv}`);
      }
    }
  }

  return fixResult && fixResult.errorCount > 0 ? 1 : 0;
}
