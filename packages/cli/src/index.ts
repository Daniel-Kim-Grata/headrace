import {
  type AccountRecord,
  HeadraceStore,
  type RoutingPreset,
  type TaskClass,
  type TaskWeight,
  type TrustTier,
  WORKFLOW_PACKS,
  type WorkflowPackId,
  composeGoal,
  computeAccountSpilloverUrgency,
  createDemoPool,
  listWorkflowPacks,
  probeHostCapabilities,
  routeTask,
  summarizePoolSpillover,
} from "@headrace/core";
import { startGateway } from "@headrace/gateway";

export interface CliIo {
  stdout: (line: string) => void;
  stderr: (line: string) => void;
}

const DEFAULT_IO: CliIo = {
  stdout: (line) => console.log(line),
  stderr: (line) => console.error(line),
};

interface ParsedArgs {
  positionals: string[];
  flags: Record<string, string | boolean>;
}

export function parseArgs(argv: string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i] ?? "";
    if (!token.startsWith("--")) {
      positionals.push(token);
      continue;
    }
    const stripped = token.slice(2);
    const eqIdx = stripped.indexOf("=");
    if (eqIdx !== -1) {
      flags[stripped.slice(0, eqIdx)] = stripped.slice(eqIdx + 1);
      continue;
    }
    const next = argv[i + 1];
    if (next && !next.startsWith("--")) {
      flags[stripped] = next;
      i += 1;
    } else {
      flags[stripped] = true;
    }
  }
  return { positionals, flags };
}

function renderBar(fraction: number, width = 8): string {
  const clamped = Math.max(0, Math.min(1, fraction));
  const filled = Math.round(clamped * width);
  return `${"█".repeat(filled)}${"░".repeat(width - filled)}`;
}

function formatDuration(ms: number): string {
  const totalMins = Math.max(0, Math.round(ms / 60_000));
  const days = Math.floor(totalMins / (60 * 24));
  const hours = Math.floor((totalMins % (60 * 24)) / 60);
  const mins = totalMins % 60;
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${mins}m`;
  return `${mins}m`;
}

function loadOrCreatePool(store: HeadraceStore, nowMs: number): AccountRecord[] {
  const existing = store.loadPool();
  if (existing.length > 0) return existing;
  return createDemoPool(nowMs);
}

function printHelp(io: CliIo): void {
  io.stdout(`Headrace — Zero-Spillover AI Subscription Router & Auto-Composer

Usage:
  headrace pool demo [--home <dir>] [--json]
      Write a realistic 5-account multi-subscription demo pool.

  headrace pool status [--home <dir>] [--json]
      Display connected reservoirs, reset countdowns, and spillover drain urgency.

  headrace route "<task>" [--class <taskClass>] [--preset <preset>] [--weight light|medium|heavy]
                          [--trust public|private|regulated] [--zero-retention] [--json]
      Explain the optimal (account, model) routing choice and score breakdown.

  headrace compose "<goal>" [--pack <packId>] [--preset <preset>] [--trust <tier>] [--json]
      Run Auto-Composer to generate a multi-model execution DAG + Tier 0-5 sandboxes.

  headrace workflows [--json]
      List built-in Workflow Packs (Backend CI/CD, Web QA, Mobile QA, Creative Studio, Quant Lab, Ops).

  headrace doctor [--json]
      Probe local container, MicroVM, mobile simulator, browser, media, and AI CLI runtimes.

  headrace serve [--port 7842] [--host 127.0.0.1] [--home <dir>]
      Start the local OpenAI-compatible gateway (/v1/chat/completions) and Reservoir Dashboard.
`);
}

export async function runCli(argv: string[], io: CliIo = DEFAULT_IO): Promise<number> {
  const { positionals, flags } = parseArgs(argv);
  const cmd = positionals[0];
  const asJson = flags.json === true;
  const homeOverride = typeof flags.home === "string" ? flags.home : undefined;
  const store = new HeadraceStore(homeOverride);
  const nowMs = Date.now();

  if (!cmd || cmd === "help" || flags.help === true) {
    printHelp(io);
    return 0;
  }

  if (cmd === "pool") {
    const sub = positionals[1] ?? "status";
    if (sub === "demo") {
      const demo = createDemoPool(nowMs);
      store.savePool(demo);
      if (asJson) {
        io.stdout(JSON.stringify({ saved: store.poolPath, accounts: demo.length }, null, 2));
      } else {
        io.stdout(`Saved ${demo.length}-account demo reservoir pool to ${store.poolPath}`);
      }
      return 0;
    }

    if (sub === "status") {
      const pool = loadOrCreatePool(store, nowMs);
      const summary = summarizePoolSpillover(pool, nowMs);
      const rows = pool.map((account) => {
        const spillover = computeAccountSpilloverUrgency(account, nowMs);
        return { account, spillover };
      });

      if (asJson) {
        io.stdout(JSON.stringify({ summary, accounts: rows }, null, 2));
        return 0;
      }

      io.stdout(
        `HEADRACE RESERVOIR POOL (${summary.totalAccounts} accounts: ${summary.healthyAccounts} healthy, ${summary.throttledAccounts} throttled, ${summary.authExpiredAccounts} auth_expired)`,
      );
      io.stdout("─".repeat(96));
      io.stdout(
        `${"ACCOUNT".padEnd(18)} ${"PROVIDER".padEnd(11)} ${"WEEKLY".padEnd(15)} ${"RESETS".padEnd(9)} ${"URGENCY".padEnd(10)} ${"BURST".padEnd(8)} STATE`,
      );
      for (const { account, spillover } of rows) {
        const weekly = spillover.metrics.find((m) => m.kind === "weekly" || m.kind === "monthly");
        const burst = spillover.metrics.find((m) => m.kind === "burst_5h");
        const weeklyStr = weekly
          ? `${String(Math.round(weekly.remainingFraction * 100)).padStart(3)}% ${renderBar(weekly.remainingFraction, 6)}`
          : account.billingKind.padEnd(11);
        const resetStr = weekly ? formatDuration(weekly.timeToResetMs) : "—";
        const urgStr = weekly
          ? `${weekly.paceRatio.toFixed(2)}x${weekly.riskLevel === "critical" ? "!!" : weekly.riskLevel === "high" ? "!" : ""}`
          : "0.00x";
        const burstStr = burst ? `${Math.round(burst.remainingFraction * 100)}%` : "100%";
        io.stdout(
          `${account.id.padEnd(18)} ${account.provider.padEnd(11)} ${weeklyStr.padEnd(15)} ${resetStr.padEnd(9)} ${urgStr.padEnd(10)} ${burstStr.padEnd(8)} ${account.health}`,
        );
      }
      if (summary.urgentDrainAccounts.length > 0) {
        io.stdout("");
        io.stdout("Spillover Rescue Alerts:");
        for (const u of summary.urgentDrainAccounts) {
          io.stdout(
            `  • ${u.accountId}: ${u.remainingPercent}% remaining resets in ${(u.timeToResetHours / 24).toFixed(1)}d (${u.paceRatio.toFixed(2)}x drain urgency) -> prioritized automatically`,
          );
        }
      }
      return 0;
    }

    io.stderr(`Unknown pool subcommand: ${sub}`);
    return 1;
  }

  if (cmd === "route") {
    const prompt = positionals.slice(1).join(" ").trim() || "Routing simulation";
    const pool = loadOrCreatePool(store, nowMs);
    const taskClass = (
      typeof flags.class === "string" ? flags.class : "backend_implementation"
    ) as TaskClass;
    const preset = (typeof flags.preset === "string" ? flags.preset : "balanced") as RoutingPreset;
    const weight = (typeof flags.weight === "string" ? flags.weight : "medium") as TaskWeight;
    const trustTier = (typeof flags.trust === "string" ? flags.trust : "private") as TrustTier;

    const decision = routeTask(
      pool,
      {
        promptSummary: prompt,
        taskClass,
        preset,
        weight,
        trustTier,
        requireZeroDataRetention: flags["zero-retention"] === true,
      },
      { nowMs, observations: store.loadObservations() },
    );

    if (asJson) {
      io.stdout(JSON.stringify(decision, null, 2));
      return 0;
    }

    io.stdout(decision.explanation);
    io.stdout("");
    io.stdout("Ranked Candidates:");
    for (const c of decision.rankedCandidates.slice(0, 6)) {
      io.stdout(
        `  ${c.breakdown.totalScore.toFixed(3)}  ${c.accountId.padEnd(16)} ${c.modelId.padEnd(20)} eval=${c.breakdown.evalScore.toFixed(2)} spill=${c.breakdown.spilloverUrgency.toFixed(2)} burst=${c.breakdown.burstHeadroom.toFixed(2)} cost=-${c.breakdown.marginalCostPenalty.toFixed(2)}`,
      );
    }
    if (decision.disqualified.length > 0) {
      io.stdout("");
      io.stdout("Disqualified:");
      for (const d of decision.disqualified) {
        io.stdout(
          `  [${d.reasonCode}] ${d.accountId}${d.modelId ? `/${d.modelId}` : ""}: ${d.detail}`,
        );
      }
    }
    return 0;
  }

  if (cmd === "compose") {
    const goal = positionals.slice(1).join(" ").trim();
    if (!goal) {
      io.stderr('Please provide a goal: headrace compose "<goal>" [--pack <packId>]');
      return 1;
    }
    const pool = loadOrCreatePool(store, nowMs);
    const packId =
      typeof flags.pack === "string" && flags.pack in WORKFLOW_PACKS
        ? (flags.pack as WorkflowPackId)
        : undefined;
    if (typeof flags.pack === "string" && !packId) {
      io.stderr(`Unknown workflow pack '${flags.pack}'. Run 'headrace workflows' to list packs.`);
      return 1;
    }
    const preset = typeof flags.preset === "string" ? (flags.preset as RoutingPreset) : undefined;
    const trustTier = typeof flags.trust === "string" ? (flags.trust as TrustTier) : undefined;

    const plan = composeGoal(goal, pool, {
      nowMs,
      packId,
      preset,
      trustTier,
      requireZeroDataRetention: flags["zero-retention"] === true,
      headraceHome: homeOverride,
      observations: store.loadObservations(),
    });

    if (asJson) {
      io.stdout(JSON.stringify(plan, null, 2));
      return 0;
    }

    io.stdout(`AUTO-COMPOSER PLAN: ${plan.packName} (${plan.packId})`);
    io.stdout(`Goal: ${plan.goal}`);
    io.stdout(
      `Connected families: ${plan.inventory.modelFamilies.join(", ") || "none"} · Cross-family review: ${plan.inventory.hasCrossFamilyDiversity ? "ENABLED" : "SINGLE-FAMILY FALLBACK"}`,
    );
    io.stdout("─".repeat(96));
    for (const node of plan.nodes) {
      const target = node.routing.selected
        ? `${node.routing.selected.accountId} / ${node.routing.selected.modelId} (score ${node.routing.selected.breakdown.totalScore.toFixed(3)})`
        : "UNASSIGNED";
      const deps = node.dependsOn.length > 0 ? `after [${node.dependsOn.join(", ")}]` : "entry";
      const auditTag = node.crossFamilyReviewOf
        ? ` [cross-family audit of ${node.crossFamilyReviewOf}]`
        : "";
      const gateTag = node.requiresHumanApproval ? " [HUMAN APPROVAL GATE]" : "";
      io.stdout(`• ${node.id} — ${node.title}${auditTag}${gateTag}`);
      io.stdout(`    Route:   ${target}`);
      io.stdout(
        `    Sandbox: ${node.sandbox.tier} (${node.sandbox.driver}, network=${node.sandbox.networkMode}, vaultCreds=${String(node.sandbox.mountVaultCredentials)}) · ${deps}`,
      );
    }
    if (plan.advisories.length > 0) {
      io.stdout("");
      io.stdout("Advisories:");
      for (const adv of plan.advisories) {
        io.stdout(`  ! ${adv}`);
      }
    }
    return 0;
  }

  if (cmd === "workflows") {
    const packs = listWorkflowPacks();
    if (asJson) {
      io.stdout(JSON.stringify(packs, null, 2));
      return 0;
    }
    for (const p of packs) {
      io.stdout(`${p.id.padEnd(26)} ${p.name}`);
      io.stdout(`  ${p.tagline} (${p.stages.length} stages)`);
    }
    return 0;
  }

  if (cmd === "doctor") {
    const caps = await probeHostCapabilities();
    if (asJson) {
      io.stdout(JSON.stringify(caps, null, 2));
      return 0;
    }
    io.stdout(`Headrace Host Doctor (${caps.platform}/${caps.arch}, Node ${caps.nodeVersion})`);
    io.stdout(`Supported Sandbox Tiers: ${caps.supportedTiers.join(", ")}`);
    io.stdout("Runtimes:");
    for (const [k, v] of Object.entries(caps.runtimes)) {
      io.stdout(`  ${v ? "✓" : "·"} ${k}`);
    }
    io.stdout("Provider CLIs:");
    for (const [k, v] of Object.entries(caps.clis)) {
      io.stdout(`  ${v ? "✓" : "·"} ${k}`);
    }
    return 0;
  }

  if (cmd === "serve") {
    const port = typeof flags.port === "string" ? Number(flags.port) : 7842;
    const host = typeof flags.host === "string" ? flags.host : "127.0.0.1";
    const gw = await startGateway({
      host,
      port: Number.isFinite(port) ? port : 7842,
      headraceHome: homeOverride,
    });
    io.stdout(`Headrace gateway listening on ${gw.url}`);
    io.stdout(`  Dashboard:       ${gw.url}/`);
    io.stdout(`  OpenAI Gateway:  ${gw.url}/v1/chat/completions`);
    io.stdout(`  Pool Status API: ${gw.url}/api/pool/status`);
    io.stdout("Press Ctrl+C to stop.");

    await new Promise<void>((resolve) => {
      const stop = async () => {
        await gw.close();
        resolve();
      };
      process.once("SIGINT", () => void stop());
      process.once("SIGTERM", () => void stop());
    });
    return 0;
  }

  io.stderr(`Unknown command: ${cmd}. Run 'headrace help' for usage.`);
  return 1;
}
