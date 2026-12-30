import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  AdapterRegistry,
  assertSafeModelId,
  buildVaultLoginPlan,
  resolveOllamaBaseUrl,
  runInteractiveVaultLogin,
  validateUpstreamBaseUrl,
} from "@headrace/adapters";
import {
  type AccountBillingKind,
  type AccountRecord,
  type AdapterKind,
  AuthBroker,
  type ClientConnectTarget,
  HEADRACE_VERSION,
  HIVE_LEASE_MODES,
  HIVE_MEMORY_KINDS,
  HIVE_RECORD_KINDS,
  HIVE_SIGNAL_KINDS,
  HeadraceStore,
  HiveCoordinationStore,
  type HiveLeaseMode,
  type HiveMemoryKind,
  HiveMemoryStore,
  type HiveRecordKind,
  type HiveScope,
  type HiveSignalKind,
  type HiveSourceOrigin,
  MAX_SECRET_PLAINTEXT_BYTES,
  type ProviderKind,
  QuotaReservationBook,
  QuotaTrajectoryTracker,
  type QuotaWindowKind,
  RequestPacer,
  type RoutingPreset,
  SPILLOVER_LEDGER_CSV_HEADER,
  type SpilloverSeriesBucketKind,
  type TaskClass,
  type TaskWeight,
  type TrustTier,
  VALID_CONNECT_TARGETS,
  VALID_QUOTA_WINDOW_KINDS,
  WORKFLOW_PACKS,
  type WorkflowPackId,
  assertNotSymlink,
  assertSafeAccountId,
  assertSafeApiKeyEnvVarName,
  assertSafeRecordId,
  assertSafeSecretName,
  assertSafeWorkspaceId,
  auditStoreLedger,
  buildClientConnectSnippets,
  buildHandoffCapsule,
  buildSpilloverLedgerEntry,
  buildSpilloverTimeSeries,
  classifyProviderError,
  compileStageContext,
  composeGoal,
  computeAccountSpilloverUrgency,
  consolidateHiveMemory,
  createDemoPool,
  deleteVaultSecret,
  ensureGatewayTokenFile,
  formatSpilloverLedgerCsvRow,
  isAccountUnavailable,
  listVaultSecrets,
  listWorkflowPacks,
  mergeQuotaSnapshot,
  parseVirtualModelAlias,
  removeAccountQuotaWindow,
  resolveHeadraceHome,
  resolveWorkspaceId,
  routeTask,
  saveVaultSecret,
  scanStalledSessions,
  summarizePoolSpillover,
  summarizeStoreLedger,
  upsertAccountQuotaWindow,
  withVaultLock,
} from "@headrace/core";
import { startGateway } from "@headrace/gateway";
import {
  type BlindEvalCase,
  type BlindEvalVerdict,
  type MicroVmRuntime,
  approveAndResumeDagRun,
  buildBlindEvalPacket,
  ensureEvidenceAttestationKey,
  gradeBlindEval,
  probeHostHeadroom,
  resumeDagRun,
  runContainerVerification,
  runCreativeSensoryCheck,
  runMicroVmVerification,
  runMobileQa,
  runPlaywrightQa,
  runWorktreeCheck,
  startPersistedDagRun,
  verifyEvidencePack,
} from "@headrace/sandboxes";
import { runAlertsCommand } from "./alertsCommand.js";
import { runArenaCommand } from "./arenaCommand.js";
import { runCalibrateCommand } from "./calibrateCommand.js";
import { runCostsCommand } from "./costsCommand.js";
import { DEFAULT_DAEMON_AUTOSYNC_INTERVAL_MS, readGatewayTokenFile } from "./daemon.js";
import { runGuardrailsCommand } from "./guardrailsCommand.js";
import { runHandoffCommand } from "./handoffCommand.js";
import { runHistoryCommand } from "./historyCommand.js";
import { runMcpCommand } from "./mcpStdio.js";
import { runEnvCommand, runWrapCommand } from "./proxyWrapCommand.js";
import { runRecipeCommand } from "./recipeCommand.js";
import { runReplayCommand } from "./replayCommand.js";
import { runSetupCommand } from "./setupCommand.js";
import {
  type CliRuntimeDeps,
  collectDoctorExtras,
  runDaemonCommand,
  runDiscoverCommand,
  runInfraCommand,
  runOpenCommand,
  runSwarmCommand,
  runUsageCommand,
} from "./v09Commands.js";
import { runWatchCommand } from "./watchCommand.js";

export {
  DEFAULT_DAEMON_AUTOSYNC_INTERVAL_MS,
  DEFAULT_DAEMON_AUTOSYNC_INTERVAL_SEC,
  DEFAULT_DAEMON_HOST,
  DEFAULT_DAEMON_PORT,
  DEFAULT_DAEMON_PROBE_INTERVAL_SEC,
  LAUNCH_AGENT_FILENAME,
  LAUNCH_AGENT_LABEL,
  type DaemonActionResult,
  type DaemonDeps,
  type DaemonExecFileFn,
  type DaemonFetchFn,
  type DaemonInstallResult,
  type DaemonLifecycleOptions,
  type DaemonLogsResult,
  type DaemonPlistConfig,
  type DaemonStatusResult,
  type DaemonTokenFilesResult,
  type LaunchAgentPlistOptions,
  ensureDaemonTokenFiles,
  generateLaunchAgentPlist,
  getDaemonStatus,
  installDaemon,
  parseAutoSyncStatus,
  readDaemonLogs,
  readDaemonPlistConfig,
  readGatewayTokenFile,
  resolveCliBinPath,
  resolveDaemonLogPath,
  resolveDefaultLaunchPath,
  resolvePlistPath,
  resolveStableNodeExecPath,
  restartDaemon,
  startDaemon,
  stopDaemon,
  uninstallDaemon,
} from "./daemon.js";
export {
  MAX_STDIO_MESSAGE_BYTES,
  type AdminHeaderScope,
  type McpBridgeMode,
  type ResolveLocalGatewayBridgeTargetOptions,
  type ResolvedGatewayBridgeTarget,
  type StdioMcpBridgeHandle,
  type StdioMcpBridgeOptions,
  type StdioMcpBridgeStats,
  createStdioMcpBridge,
  resolveLocalGatewayBridgeTarget,
  runMcpCommand,
  shouldAttachAdminHeader,
} from "./mcpStdio.js";
export { type CliRuntimeDeps, findExecutableOnPath, runOpenCommand } from "./v09Commands.js";
export { runAlertsCommand } from "./alertsCommand.js";
export { type RunArenaCommandParams, runArenaCommand } from "./arenaCommand.js";
export { runCalibrateCommand } from "./calibrateCommand.js";
export { runCostsCommand } from "./costsCommand.js";
export { runGuardrailsCommand } from "./guardrailsCommand.js";
export { type RunHandoffCommandParams, runHandoffCommand } from "./handoffCommand.js";
export { runHistoryCommand } from "./historyCommand.js";
export { runRecipeCommand } from "./recipeCommand.js";
export { runReplayCommand } from "./replayCommand.js";
export { runSetupCommand } from "./setupCommand.js";
export {
  WATCH_VIEW_TABS,
  type WatchKeyAction,
  type WatchTuiState,
  type WatchViewTab,
  type WatchViewTabSpec,
  createInitialWatchTuiState,
  parseWatchKeyEvents,
  parseWatchTabFlag,
  reduceWatchKeyEvent,
  renderWatchInlineKeybar,
  renderWatchTabBar,
} from "./watchTui.js";
export {
  type ParsedWrapArgv,
  type ProxySpawnFn,
  type ProxySpawnResult,
  type RunEnvCommandParams,
  type RunWrapCommandDeps,
  createDefaultProxySpawner,
  parseWrapArgv,
  runEnvCommand,
  runWrapCommand,
} from "./proxyWrapCommand.js";
export {
  WATCH_CORE_TASK_CLASSES,
  type CollectWatchSnapshotOptions,
  type RenderWatchFrameOptions,
  type WatchBestModelEntry,
  type WatchPoolRow,
  type WatchRecentEvent,
  type WatchSnapshot,
  collectWatchSnapshot,
  renderWatchFrame,
  runWatchCommand,
} from "./watchCommand.js";

export interface CliIo {
  stdout: (line: string) => void;
  stderr: (line: string) => void;
  stdoutRaw?: (chunk: string) => void;
  stdin?: () => Promise<string>;
  signal?: AbortSignal;
}

const DEFAULT_IO: CliIo = {
  stdout: (line) => console.log(line),
  stderr: (line) => console.error(line),
  stdoutRaw: (chunk) => {
    process.stdout.write(chunk);
  },
};

const BOOLEAN_FLAGS = new Set([
  "json",
  "help",
  "version",
  "zero-retention",
  "run",
  "dry-run",
  "force",
  "verified",
  "include-quarantined",
  "to-memory",
  "record",
  "allow-payg",
  "allow-conflict",
  "audit",
  "require-signed",
  "require-auth",
  "demo",
  "with-hive",
  "stream",
  "apply",
  "cross-family",
  "once",
  "standalone",
  "allow-live-swarms",
  "allow-admin",
  "print-only",
  "judge",
  "no-judge",
  "full",
  "ack-all",
  "evaluate",
  "all",
  "resolved",
  "notify-macos",
  "no-color",
  "unset",
  "no-health-check",
  "list",
  "latest",
  "enable",
  "disable",
  "include-claude-profiles",
  "by-repo",
]);

async function readBoundedResponseText(res: Response, maxBytes: number): Promise<string> {
  if (!res.body) return "";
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

function readBoundedUtf8FromFd(fd: number, maxBytes: number, filePath: string): string {
  const chunks: Buffer[] = [];
  const buf = Buffer.allocUnsafe(Math.min(8192, Math.max(1, maxBytes)));
  let total = 0;
  while (true) {
    const n = fs.readSync(fd, buf, 0, buf.length, null);
    if (n <= 0) break;
    total += n;
    if (total > maxBytes) {
      throw new Error(`File '${filePath}' exceeds ${maxBytes}-byte limit.`);
    }
    chunks.push(Buffer.from(buf.subarray(0, n)));
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

/**
 * Runs a DAG operation with Ctrl-C wired to an AbortSignal, so an interrupted run is persisted
 * as failed (and resumable with `headrace runs resume`) instead of being abandoned mid-write.
 */
async function withSigintAbort<T>(
  fn: (signal: AbortSignal) => Promise<T>,
  callerSignal?: AbortSignal,
): Promise<T> {
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  if (callerSignal?.aborted) {
    controller.abort();
  } else if (callerSignal) {
    callerSignal.addEventListener("abort", onAbort, { once: true });
  }
  process.once("SIGINT", onAbort);
  try {
    return await fn(controller.signal);
  } finally {
    process.removeListener("SIGINT", onAbort);
    callerSignal?.removeEventListener("abort", onAbort);
  }
}

const VALUE_FLAGS = new Set([
  "home",
  "class",
  "preset",
  "weight",
  "trust",
  "pack",
  "port",
  "host",
  "auth-token",
  "auth-token-file",
  "admin-token-file",
  "id",
  "label",
  "provider",
  "adapter",
  "plan",
  "models",
  "base-url",
  "api-key-env",
  "api-key-secret",
  "parallel",
  "export",
  "series",
  "out",
  "pubkey",
  "tier",
  "image",
  "runtime",
  "cpus",
  "memory",
  "cwd",
  "heldout",
  "commit",
  "digest",
  "device",
  "flow",
  "platform",
  "video",
  "fps",
  "persona",
  "project",
  "test-file",
  "workspace",
  "scope",
  "kind",
  "title",
  "summary",
  "details",
  "files",
  "tags",
  "origin",
  "evidence",
  "supersedes",
  "session",
  "goal",
  "budget",
  "mode",
  "memory-kind",
  "reason",
  "limit",
  "probe-interval",
  "agent",
  "to",
  "to-role",
  "role",
  "paths",
  "intent",
  "lease",
  "since",
  "ttl-sec",
  "idempotency-key",
  "ref-record",
  "links",
  "fixtures",
  "verdicts",
  "seed",
  "task",
  "min-recall",
  "max-fp",
  "window",
  "remaining",
  "resets-in",
  "resets-at",
  "clear-window",
  "model",
  "gateway",
  "url",
  "rounds",
  "repo",
  "tab",
  "min-samples",
  "file",
  "vars",
  "description",
  "name",
  "billing",
  "ollama-url",
  "watch",
  "hours",
  "plist-dir",
  "lines",
  "interval",
  "autosync-interval",
  "accounts",
  "count",
  "judge-model",
  "timeout-sec",
  "ack",
  "severity",
  "warn",
  "critical",
  "surplus-hours",
  "days",
  "shell",
  "target",
  "account",
  "tool",
  "reserve-floor",
  "provider-floor",
  "pool-floor",
  "soft-daily",
  "hard-daily",
  "soft-monthly",
  "hard-monthly",
  "on-exceeded",
  "traffic-class",
  "type",
  "format",
  "harnesses",
  "bin",
]);

const VALID_TASK_CLASSES = new Set<TaskClass>([
  "architecture_planning",
  "backend_implementation",
  "frontend_ui_design",
  "bug_triage_debugging",
  "adversarial_code_review",
  "browser_e2e_qa",
  "mobile_qa",
  "multimodal_creative_review",
  "copy_and_scriptwriting",
  "quant_math_modeling",
  "fast_indexing_grep",
]);

const VALID_PRESETS = new Set<RoutingPreset>([
  "balanced",
  "drain_first",
  "quality_first",
  "conserve_cost",
]);

const VALID_WEIGHTS = new Set<TaskWeight>(["light", "medium", "heavy"]);
const VALID_TRUST_TIERS = new Set<TrustTier>(["public", "private", "regulated"]);
const VALID_PROVIDERS = new Set<ProviderKind>([
  "openai",
  "anthropic",
  "google",
  "antigravity",
  "openrouter",
  "local",
  "custom",
]);
const VALID_ADAPTERS = new Set<AdapterKind>([
  "openai_compat",
  "anthropic_compat",
  "codex_cli",
  "claude_cli",
  "gemini_cli",
  "agy_cli",
  "ollama",
  "mock",
]);
const VALID_BILLING_KINDS = new Set<AccountBillingKind>([
  "subscription",
  "prepaid_credits",
  "api_payg",
  "local_free",
]);

export interface ParsedArgs {
  positionals: string[];
  afterDoubleDash: string[];
  flags: Record<string, string | boolean>;
  error?: string;
}

/**
 * Strict schema-aware CLI argument parser.
 */
export function parseArgs(argv: string[]): ParsedArgs {
  const positionals: string[] = [];
  const afterDoubleDash: string[] = [];
  const flags: Record<string, string | boolean> = {};

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i] ?? "";
    if (token === "--") {
      afterDoubleDash.push(...argv.slice(i + 1));
      break;
    }
    if (!token.startsWith("--")) {
      positionals.push(token);
      continue;
    }

    const stripped = token.slice(2);
    const eqIdx = stripped.indexOf("=");
    const name = eqIdx !== -1 ? stripped.slice(0, eqIdx) : stripped;
    const inlineValue = eqIdx !== -1 ? stripped.slice(eqIdx + 1) : undefined;

    if (BOOLEAN_FLAGS.has(name)) {
      if (inlineValue === undefined || inlineValue === "true") {
        flags[name] = true;
      } else if (inlineValue === "false") {
        flags[name] = false;
      } else {
        return {
          positionals,
          afterDoubleDash,
          flags,
          error: `Flag '--${name}' expects a boolean ('true' or 'false'), got '${inlineValue}'.`,
        };
      }
      continue;
    }

    if (VALUE_FLAGS.has(name)) {
      if (inlineValue !== undefined) {
        if (!inlineValue) {
          return {
            positionals,
            afterDoubleDash,
            flags,
            error: `Flag '--${name}' requires a non-empty value.`,
          };
        }
        flags[name] = inlineValue;
        continue;
      }
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) {
        return { positionals, afterDoubleDash, flags, error: `Flag '--${name}' requires a value.` };
      }
      flags[name] = next;
      i += 1;
      continue;
    }

    return {
      positionals,
      afterDoubleDash,
      flags,
      error: `Unknown flag '--${name}'. Run 'headrace help' for usage.`,
    };
  }

  return { positionals, afterDoubleDash, flags };
}

function validateEnumFlag<T extends string>(
  raw: string | boolean | undefined,
  valid: ReadonlySet<T>,
  flagName: string,
  fallback: T,
): { ok: true; value: T } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true, value: fallback };
  if (typeof raw !== "string" || !valid.has(raw as T)) {
    return {
      ok: false,
      error: `Invalid '--${flagName}' value '${String(raw)}'. Allowed: ${[...valid].join(", ")}.`,
    };
  }
  return { ok: true, value: raw as T };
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

function parseStrictIntFlag(
  raw: string | boolean | undefined,
  flagName: string,
  min: number,
  max: number,
): { ok: true; value: number } | { ok: false; error: string } {
  if (typeof raw !== "string" || !/^\d+$/.test(raw.trim())) {
    return {
      ok: false,
      error: `Invalid '--${flagName}' value '${String(raw)}': expected integer in ${min}..${max}.`,
    };
  }
  const parsed = Number(raw.trim());
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    return {
      ok: false,
      error: `Invalid '--${flagName}' value '${raw}': expected integer in ${min}..${max}.`,
    };
  }
  return { ok: true, value: parsed };
}

function loadHydratedPoolContext(store: HeadraceStore, nowMs: number) {
  const pool = loadOrCreatePool(store, nowMs);
  const authBroker = new AuthBroker({ lockDir: store.locksDir });
  const trajectoryTracker = new QuotaTrajectoryTracker();
  try {
    authBroker.loadFromStore(store, pool, trajectoryTracker, nowMs);
  } catch {
    // Ignore unreadable auth-state in CLI read paths.
  }
  trajectoryTracker.recordPool(pool, nowMs);
  const customModels = store.loadCustomModels();
  return { pool, authBroker, trajectoryTracker, customModels };
}

function resolveCliWorkspace(flags: Record<string, string | boolean>): string {
  if (typeof flags.workspace === "string") {
    return assertSafeWorkspaceId(flags.workspace);
  }
  const dir = typeof flags.cwd === "string" ? flags.cwd : process.cwd();
  return resolveWorkspaceId(dir);
}

function printHelp(io: CliIo): void {
  io.stdout(`Headrace v${HEADRACE_VERSION} — Model & Subscription Orchestrator, Multi-Model Swarms, Live Telemetry, Hive Memory & QA Sandboxes

Usage:
  headrace demo [--class <taskClass>] [--json]
      Simulate routing and a retry offline, without reading or writing your saved pool.

  headrace pool demo [--home <dir>] [--force] [--json]
      Save 5 synthetic accounts. Replacing a pool or resetting existing account state requires --force.

  headrace pool status [--home <dir>] [--json]
      Display connected reservoirs, reset countdowns, and spillover drain urgency.

  headrace pool add --id <id> --provider <openai|anthropic|google|antigravity|openrouter|local>
                    --adapter <codex_cli|claude_cli|gemini_cli|agy_cli|ollama|openai_compat|anthropic_compat>
                    --models <m1,m2> [--plan <name>] [--billing <subscription|prepaid_credits|api_payg|local_free>]
                    [--base-url <url>] [--api-key-env <ENV> | --api-key-secret <vaultName>]
                    [--zero-retention] [--home <dir>] [--json]
      Register a subscription CLI vault, Ollama local daemon, or OpenAI/Anthropic API account into pool.json.

  headrace arena "<prompt>" [--models m1,m2] [--accounts a1,a2] [--count 2..4] [--class <c>] [--preset <p>]
                            [--weight light|medium|heavy] [--judge|--no-judge] [--judge-model <m>]
                            [--timeout-sec <n>] [--trust <t>] [--zero-retention] [--dry-run] [--full]
                            [--gateway <url>] [--auth-token-file <path>] [--admin-token-file <path>] [--home <dir>] [--json]
  headrace arena list [--limit <n>] [--gateway <url>] [--home <dir>] [--json]
  headrace arena show <id> [--full] [--gateway <url>] [--home <dir>] [--json]
      Run a Cross-Model Live A/B Arena comparing 2-4 models concurrently on TTFT, latency, tok/s, USD equivalent, and quota impact with optional blind 3rd-family rubric judging.

  headrace alerts [--all|--resolved] [--severity info|warning|critical] [--ack <id>|--ack-all] [--evaluate]
                  [--warn <pct>] [--critical <pct>] [--surplus-hours <h>] [--limit <n>]
                  [--gateway <url>] [--auth-token-file <path>] [--admin-token-file <path>] [--home <dir>] [--json]
      Inspect, evaluate, and acknowledge proactive quota alerts (low quota warnings/criticals, exhaustions, reset recoveries, and expiring surplus windows).

  headrace discover [--apply] [--ollama-url <url>] [--home <dir>] [--json]
  headrace sync-local [--apply] [--dry-run] [--watch <sec>] [--ollama-url <url>] [--home <dir>] [--json]
      Discover local subscriptions (Antigravity dual-pool, Claude Max, Codex, Gemini CLI, Ollama) and optionally sync into pool.json.

  headrace usage [--by-repo] [--repo <name>] [--provider <p>] [--hours <n>] [--ollama-url <url>] [--home <dir>] [--json]
      Show live ASCII quota bars, quota runway forecasts & pace badges, reset countdowns, token & USD burn, per-repo spend attribution, spillover savings ledger, and active sessions radar.

  headrace costs [show | set <accountId|planGroup|provider> <usd> [--scope account|plan-group|provider] | reset [<target>] [--scope ...]]
                 [--gateway <url>] [--auth-token-file <path>] [--admin-token-file <path>] [--home <dir>] [--json]
      View and configure monthly subscription cost overrides ($0-$10,000) used across ROI analytics and the Cockpit History panel.

  headrace watch [--tab all|quotas|burn|alerts|sessions] [--interval <sec>] [--once] [--no-color]
                 [--gateway <url>] [--auth-token-file <path>] [--admin-token-file <path>]
                 [--preset <p>] [--hours <n>] [--home <dir>] [--json]
  headrace top   (alias for watch)
      Interactive 5-tab live terminal cockpit (keys: 1-5 tabs, r refresh, s sync, a ack alerts, c color, ? keybar, q quit).

  headrace calibrate [show | apply [--mode merge|replace] [--dry-run] | reset]
                     [--min-samples <1..100>] [--days <1..365>] [--model <id>] [--class <tc>]
                     [--gateway <url>] [--auth-token-file <path>] [--admin-token-file <path>] [--home <dir>] [--json]
      Aggregate real Arena, Swarm, and Spillover Ledger outcomes into empirical model calibration scores and apply them to routing priors.

  headrace recipe <list | show <id> | save <id> | delete <id> | run <id>>
  headrace guardrails [show|set|reset|check] [--reserve-floor <0..95>] [--hard-daily <usd>] [--on-exceeded <policy>]
  headrace replay [<id>|--latest] [--type swarm|arena] [--format text|md|json] [--out <file>]
  headrace setup [--dry-run|--apply] [--harnesses all|antigravity,claude,codex,cursor,gemini] [--allow-live-swarms]
                  [--goal "<text>"] [--workspace <ws>] [--vars '<json-or-k=v>'] [--file <jsonPath>]
                  [--name <n>] [--mode <m>] [--preset <p>] [--rounds <1..4>] [--parallel <1..8>]
                  [--dry-run] [--gateway <url>] [--auth-token-file <path>] [--admin-token-file <path>] [--home <dir>] [--json]
      List, inspect, save, delete, and run built-in or user-saved multi-model Swarm Recipes.

  headrace wrap [options] <claude|codex> [tool-args...]
      Launch Claude Code or Codex CLI through your local Headrace failover gateway (auto-loads 0600 vault token into child process memory only, unsets ambient ANTHROPIC_API_KEY, and forwards all trailing CLI flags verbatim).

  headrace env [--target all|claude|codex] [--shell sh|bash|zsh|fish|powershell] [--preset <p>] [--model <m>] [--unset] [--gateway <url>] [--auth-token-file <path>] [--home <dir>] [--json]
      Emit secret-free shell export/unset statements (eval "$(headrace env)") pointing Claude Code and Codex CLI at your local gateway without printing raw tokens.

  headrace handoff [sessionId] [--list] [--run [--stream]] [--tool claude|codex|antigravity] [--preset <p>] [--account <id>] [--model <m>] [--budget <400..6000>] [--record] [--gateway <url>] [--home <dir>] [--json]
      Discover stalled Claude Code, Codex CLI, and Antigravity Brain sessions, build redacted planGroup-aware failover handoff plans/capsules, or execute a live continuation onto a healthy subscription.

  headrace history [--days <1..30>] [--provider <p>] [--account <id>] [--gateway <url>] [--auth-token-file <path>] [--no-color] [--home <dir>] [--json]
      Show persisted zero-PII telemetry history ring-buffer analytics: subscription ROI, net value saved, weekly utilization, reset waste, peak UTC burn hours, and per-pool sparklines.

  headrace mcp [--mode auto|gateway|direct] [--standalone] [--gateway <url>] [--auth-token-file <path>]
               [--allow-live-swarms] [--allow-admin] [--admin-token-file <path>] [--home <dir>]
      Zero-secret-leak local stdio MCP bridge (NDJSON) exposing 26 tools with automatic loopback gateway auth, token rotation retry, and offline direct fallback.

  headrace open [--gateway <url>] [--print-only] [--home <dir>]
      Open the local Headrace Cockpit in your browser (or print the resolved URL and auth requirement with --print-only).

  headrace swarm run "<goal>" [--mode dag|fanout|pipeline|debate] [--rounds <1..4>] [--pack <id>] [--preset <p>] [--parallel <1..8>]
                              [--models <csv>] [--cross-family] [--dry-run] [--gateway <url>]
                              [--auth-token-file <path>] [--admin-token-file <path>] [--home <dir>] [--json]
  headrace swarm list [--gateway <url>] [--auth-token-file <path>] [--home <dir>] [--json]
  headrace swarm show <id> [--gateway <url>] [--auth-token-file <path>] [--home <dir>] [--json]
  headrace swarm cancel <id> [--gateway <url>] [--auth-token-file <path>] [--admin-token-file <path>] [--home <dir>] [--json]
      Launch, stream, inspect, and cancel multi-model DAG, cross-family fanout, pipeline, or multi-round adversarial debate swarms.

  headrace infra [--home <dir>] [--json]
      Display host infrastructure matrix across AI CLIs, agswitch, work-radar, agent-sync, LaunchAgent, and RAM/disk/swap headroom.

  headrace daemon <install|uninstall|status|start|stop|restart|logs>
                  [--port 7842] [--host 127.0.0.1] [--require-auth] [--probe-interval 300]
                  [--autosync-interval 300] [--notify-macos] [--lines 50] [--home <dir>] [--plist-dir <dir>] [--json]
      Install and manage the macOS LaunchAgent (com.headrace.gateway) with 0600 file-based auth/admin tokens, background auto-sync, and optional macOS quota alert notifications.

  headrace pool remove <accountId> [--home <dir>] [--json]
  headrace pool <enable|disable|reset-health> <accountId> [--home <dir>] [--json]
  headrace pool quota <accountId> --window <burst_5h|daily|weekly|monthly|credits>
                      --remaining <0..100> [--resets-in <e.g. 3d|4h30m> | --resets-at <iso>]
                      [--clear-window <kind>] [--home <dir>] [--json]
      Manage pool lifecycle, pause/resume accounts, clear tripped lockouts, and update quota windows.

  headrace pool probe [--home <dir>] [--json]
      Run zero-burn CLI quota probes across configured accounts and refresh pool & trajectories.

  headrace pool trajectories [--home <dir>] [--json]
      Show per-account burn velocity, projected spillover at reset, and early exhaustion ETAs.

  headrace ask "<prompt>" [--class <taskClass>] [--preset <preset>] [--weight light|medium|heavy]
                          [--model <id|auto|headrace/...>] [--trust <tier>] [--zero-retention]
                          [--with-hive] [--workspace <id>] [--cwd <dir>] [--stream]
                          [--gateway <url>] [--auth-token-file <path>] [--home <dir>] [--json]
      Dispatch a prompt directly through the spillover router (locally or via a running gateway) with automatic failover.

  headrace connect [all|env|openai|anthropic|claude-code|codex|cursor|mcp|mcp-stdio]
                   [--url <http://127.0.0.1:7842>] [--require-auth] [--home <dir>] [--json]
      Print ready-to-paste client integration snippets for OpenAI/Anthropic SDKs, Claude Code, Codex, Cursor, and MCP (HTTP & zero-token stdio).

  headrace ping [--url <http://127.0.0.1:7842>] [--auth-token-file <path>] [--json]
      Check health, latency, and pool summary of a running local Headrace gateway.

  headrace auth login <accountId> [--dry-run] [--home <dir>] [--json]
      Launch official CLI OAuth sign-in inside an isolated 0700 vault home for <accountId>.

  headrace auth reset <accountId> [--home <dir>] [--json]
      Put an account back in rotation after you fix its API key or configuration.

  headrace auth status [accountId] [--home <dir>] [--json]
      Run zero-burn auth/quota status checks across CLI accounts.

  headrace auth health [--home <dir>] [--json]
      Inspect persistent AuthBroker FSM health, circuit breakers, and proactive token refresh state.

  headrace route "<task>" [--class <taskClass>] [--preset <preset>] [--weight light|medium|heavy]
                          [--trust public|private|regulated] [--zero-retention] [--json]
      Explain the optimal (account, model) routing choice and score breakdown.

  headrace compose "<goal>" [--pack <packId>] [--preset <preset>] [--trust <tier>]
                            [--workspace <id>] [--cwd <dir>] [--zero-retention]
                            [--run [--parallel <1..16>]] [--json]
      Run Auto-Composer to generate (or with --run, execute & persist) a multi-model DAG.

  headrace runs <list|show <runId>|approve <runId> --digest <sha256> [--parallel <1..16>]|resume <runId> [--force] [--parallel <1..16>]> [--home <dir>] [--json]
      Inspect persisted DAG runs and resume runs paused at SHA-256 human approval gates.

  headrace hive blackboard [--workspace <id>] [--cwd <dir>] [--kind <k1,k2>] [--trust <tier>] [--include-quarantined] [--json]
  headrace hive query "<query>" [--workspace <id>] [--cwd <dir>] [--scope all|blackboard|memory] [--files <f1,f2>] [--trust <tier>] [--json]
  headrace hive post --kind <kind> --title "<title>" --summary "<summary>" [--files <f1:line,f2>] [--tags <t1,t2>] [--trust <tier>] [--origin <origin>] [--verified] [--evidence <packId>] [--commit <sha>] [--json]
  headrace hive <promote|reject> <recordId> [--workspace <id>] [--to-memory] [--memory-kind <kind>] [--evidence <packId>] [--reason "<why>"] [--json]
  headrace hive handoff [--session <sessionId>] [--goal "<goal>"] [--workspace <id>] [--cwd <dir>] [--trust <tier>] [--budget <tokens>] [--record] [--json]
  headrace hive consolidate [--workspace <id>] [--cwd <dir>] [--mode auto|local|spillover] [--dry-run] [--allow-payg] [--json]
  headrace hive claim --agent <id> --paths <p1,p2> --intent "<msg>" [--mode exclusive_write|shared_read] [--ttl-sec <n>] [--workspace <id>] [--json]
  headrace hive release --lease <leaseId> --agent <id> [--force] [--workspace <id>] [--json]
  headrace hive leases [--workspace <id>] [--json]
  headrace hive signal --kind <kind> --agent <from> --summary "<msg>" [--to <agent>] [--to-role <role>] [--files <f1,f2>] [--ref-record <id>] [--workspace <id>] [--json]
  headrace hive poll [--agent <id>] [--role <role>] [--files <f1,f2>] [--since <seq>] [--trust <tier>] [--workspace <id>] [--json]
      Repo-scoped Hive Blackboard, hybrid RRF memory retrieval, cooperative scope leases, delta signals, and consolidation.

  headrace verify [--tier 0|1|2|3|4|5] [--cwd <dir>] [--image <oci-image>] [--runtime gvisor|tart|firecracker]
                  [--cpus <n>] [--memory <mb>] [--heldout <dir>] [--base-url <url>] [--platform ios|android]
                  [--device <id>] [--flow <path>] [--video <path>] [--fps <n>] [--commit <sha>] [--home <dir>] [--json] -- <command...>
      Run a Tier 0-5 verification check and emit a SHA-256 + Ed25519 attested QA Evidence Pack.

  headrace eval blind --fixtures <json> [--task "<prompt>"] [--seed <seed>] [--verdicts <json>]
                      [--min-recall <0..1>] [--max-fp <0..1>] [--json]
      Build a label-stripped randomized blind-control QA packet and optionally grade reviewer verdicts.

  headrace radar [--home <dir>] [--json]
      Scan local Claude Code & Codex sessions for rate-limit/auth stalls and generate
      handoff recommendations onto healthy expiring surplus accounts.

  headrace workflows [--json]
      List built-in Workflow Packs.

  headrace doctor [--ollama-url <url>] [--plist-dir <dir>] [--home <dir>] [--json]
      Probe local container, MicroVM, mobile simulator, browser, media, AI CLIs (including agy), live Ollama, global CLI, and LaunchAgent status.

  headrace evidence keygen [--home <dir>] [--json]
  headrace evidence verify <packDir> [--require-signed] [--pubkey <pemPath>] [--home <dir>] [--json]
      Manage local Ed25519 QA Evidence Pack signing keys and verify signed/attested evidence packs.

  headrace auth init-token [--home <dir>] [--json]
  headrace auth set-secret <name> [--home <dir>] [--json]    (reads secret from stdin)
  headrace auth list-secrets [--home <dir>] [--json]
  headrace auth delete-secret <name> [--home <dir>] [--json]
      Manage per-install 0600 gateway auth tokens and AES-256-GCM encrypted vault API secrets.

  headrace savings [--audit] [--series hour|day|week] [--export csv|ndjson] [--out <file>] [--home <dir>] [--json]
      Inspect, audit, trend-bucket, or export the Spillover-Rescue Savings Ledger.

  headrace serve [--port 7842] [--host 127.0.0.1] [--probe-interval 300] [--autosync-interval 300] [--require-auth | --auth-token-file <path> | --auth-token <token>] [--admin-token-file <path>] [--demo] [--home <dir>]
      Start the local OpenAI + Anthropic SSE gateway (/v1/messages & count_tokens), 26-tool MCP endpoint (/mcp), Session Handoff, History/ROI, Arena & Alerts SSE APIs, Swarm SSE & Telemetry APIs, Hive API (/v1/hive/*), & Unified Cockpit Dashboard.
`);
}

function runDemo({ positionals, afterDoubleDash, flags }: ParsedArgs, io: CliIo, nowMs: number) {
  if (
    positionals.length !== 1 ||
    afterDoubleDash.length > 0 ||
    Object.keys(flags).some((key) => !["class", "json", "home"].includes(key))
  ) {
    io.stderr("Usage: headrace demo [--class <taskClass>] [--json]");
    return 1;
  }
  const task = validateEnumFlag(flags.class, VALID_TASK_CLASSES, "class", "backend_implementation");
  if (!task.ok) {
    io.stderr(task.error);
    return 1;
  }

  const pool = createDemoPool(nowMs);
  const summary = summarizePoolSpillover(pool, nowMs);
  const request = { promptSummary: "Offline demo", taskClass: task.value };
  const first = routeTask(pool, request, { nowMs });
  if (!first.selected) {
    io.stderr(first.explanation);
    return 1;
  }
  const skip = first.selected.accountId;
  const retry = routeTask(pool, { ...request, excludeAccountIds: [skip] }, { nowMs });
  if (flags.json === true) {
    io.stdout(JSON.stringify({ summary, first, retry }, null, 2));
  } else {
    io.stdout(`Offline demo · ${task.value} · ${summary.totalAccounts} synthetic accounts`);
    io.stdout(`First choice: ${skip} / ${first.selected.modelId}`);
    io.stdout(`  ${first.selected.reasons.join(", ")}`);
    if (retry.selected) {
      io.stdout(`Retry without ${skip}: ${retry.selected.accountId} / ${retry.selected.modelId}`);
      io.stdout(`  ${retry.selected.reasons.join(", ")}`);
    } else {
      io.stdout(retry.explanation);
    }
    io.stdout("No provider requests or changes to saved accounts. Use --json for full rankings.");
  }
  return retry.selected ? 0 : 1;
}

export async function runCli(
  argv: string[],
  io: CliIo = DEFAULT_IO,
  deps?: CliRuntimeDeps,
): Promise<number> {
  if (argv[0] === "wrap") {
    return runWrapCommand(argv.slice(1), io, {
      env: deps?.wrapEnv ?? deps?.watchEnv,
      fetch: deps?.fetch,
      spawnChild: deps?.spawnWrap,
      readTokenFile: readGatewayTokenFile,
    });
  }

  const parsed = parseArgs(argv);
  if (parsed.error) {
    io.stderr(parsed.error);
    return 1;
  }

  const { positionals, afterDoubleDash, flags } = parsed;
  const cmd = positionals[0];
  const asJson = flags.json === true;
  const nowMs = deps?.nowMs ? deps.nowMs() : Date.now();

  if (cmd === "version" || flags.version === true) {
    if (asJson) {
      io.stdout(JSON.stringify({ name: "headrace", version: HEADRACE_VERSION }, null, 2));
    } else {
      io.stdout(`headrace v${HEADRACE_VERSION}`);
    }
    return 0;
  }

  if (!cmd || cmd === "help" || flags.help === true) {
    printHelp(io);
    return 0;
  }

  if (cmd === "demo") return runDemo(parsed, io, nowMs);

  const homeOverride = typeof flags.home === "string" ? flags.home : undefined;
  const store = new HeadraceStore(homeOverride);
  if (cmd === "pool") {
    const sub = positionals[1] ?? "status";
    if (sub === "demo") {
      // A stray "false" after --force or an unsupported --dry-run must never authorize a reset.
      if (
        positionals.length !== 2 ||
        afterDoubleDash.length > 0 ||
        Object.keys(flags).some((key) => !["home", "force", "json"].includes(key))
      ) {
        io.stderr("Usage: headrace pool demo [--home <dir>] [--force] [--json]");
        return 1;
      }
      const demo = createDemoPool(nowMs);
      store.initDirs();
      try {
        const saved = await withVaultLock(
          store.locksDir,
          "pool-state",
          async () => {
            // Check under the same lock as pool add and other demo writers.
            if (
              flags.force !== true &&
              (fs.lstatSync(store.poolPath, { throwIfNoEntry: false }) ||
                fs.lstatSync(store.authStatePath, { throwIfNoEntry: false }))
            ) {
              return false;
            }
            try {
              store.savePool(demo, { createOnly: flags.force !== true });
            } catch (err) {
              if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
              throw err;
            }
            return true;
          },
          { timeoutMs: 5_000 },
        );
        if (!saved) {
          io.stderr(
            "Found a saved pool or account state. Use 'headrace demo' for an offline preview, " +
              "choose an empty --home, or pass --force to replace the pool and reset account state.",
          );
          return 1;
        }
        // A fresh seed has nothing to clear. Don't reset state another writer just created.
        if (flags.force === true) {
          const existingAuth = store.loadAuthState();
          const idsToReset = [
            ...new Set([...demo.map((a) => a.id), ...Object.keys(existingAuth?.accounts ?? {})]),
          ];
          if (idsToReset.length > 0) {
            await new AuthBroker({ lockDir: store.locksDir }).resetAccountsInStore(
              store,
              idsToReset,
              Date.now(),
            );
          }
        }
      } catch (err) {
        io.stderr(err instanceof Error ? err.message : String(err));
        return 1;
      }
      if (asJson) {
        io.stdout(JSON.stringify({ saved: store.poolPath, accounts: demo.length }, null, 2));
      } else {
        io.stdout(`Saved ${demo.length}-account demo reservoir pool to ${store.poolPath}`);
      }
      return 0;
    }

    if (sub === "add") {
      let id: string;
      try {
        id = assertSafeAccountId(typeof flags.id === "string" ? flags.id : "");
      } catch (err) {
        io.stderr(err instanceof Error ? err.message : "Flag '--id' is required.");
        return 1;
      }
      const providerRes = validateEnumFlag(flags.provider, VALID_PROVIDERS, "provider", "openai");
      if (!providerRes.ok) {
        io.stderr(providerRes.error);
        return 1;
      }
      const defaultAdapter: AdapterKind =
        providerRes.value === "anthropic"
          ? "claude_cli"
          : providerRes.value === "google"
            ? "gemini_cli"
            : providerRes.value === "antigravity"
              ? "agy_cli"
              : providerRes.value === "local"
                ? "ollama"
                : providerRes.value === "openai"
                  ? "codex_cli"
                  : "openai_compat";
      const adapterRes = validateEnumFlag(flags.adapter, VALID_ADAPTERS, "adapter", defaultAdapter);
      if (!adapterRes.ok) {
        io.stderr(adapterRes.error);
        return 1;
      }
      const modelsRaw = typeof flags.models === "string" ? flags.models : "";
      const models = Array.from(
        new Set(
          modelsRaw
            .split(",")
            .map((m) => m.trim())
            .filter(Boolean),
        ),
      );
      if (models.length === 0) {
        io.stderr("Flag '--models' is required (comma-separated model IDs).");
        return 1;
      }
      for (const modelId of models) {
        try {
          assertSafeModelId(modelId);
        } catch (err) {
          io.stderr(err instanceof Error ? err.message : `Invalid model ID '${modelId}'.`);
          return 1;
        }
      }

      const isCli =
        adapterRes.value === "codex_cli" ||
        adapterRes.value === "claude_cli" ||
        adapterRes.value === "gemini_cli" ||
        adapterRes.value === "agy_cli";
      const isOllama = adapterRes.value === "ollama";
      const isHttpCompat =
        adapterRes.value === "openai_compat" || adapterRes.value === "anthropic_compat";
      const rawBaseUrl =
        typeof flags["base-url"] === "string" ? flags["base-url"].trim() : undefined;
      let validatedBaseUrl: string | undefined;
      if (adapterRes.value === "openai_compat") {
        if (!rawBaseUrl) {
          io.stderr("Flag '--base-url' is required when using '--adapter openai_compat'.");
          return 1;
        }
        try {
          const parsedUrl = validateUpstreamBaseUrl(rawBaseUrl);
          validatedBaseUrl = `${parsedUrl.origin}${parsedUrl.pathname.replace(/\/+$/, "")}`;
        } catch (err) {
          io.stderr(err instanceof Error ? err.message : "Invalid '--base-url'.");
          return 1;
        }
      } else if (adapterRes.value === "anthropic_compat") {
        const effectiveBaseUrl = rawBaseUrl || "https://api.anthropic.com";
        try {
          const parsedUrl = validateUpstreamBaseUrl(effectiveBaseUrl);
          validatedBaseUrl = `${parsedUrl.origin}${parsedUrl.pathname.replace(/\/+$/, "")}`;
        } catch (err) {
          io.stderr(err instanceof Error ? err.message : "Invalid '--base-url'.");
          return 1;
        }
      } else if (isOllama) {
        try {
          validatedBaseUrl = resolveOllamaBaseUrl(rawBaseUrl);
        } catch (err) {
          io.stderr(err instanceof Error ? err.message : "Invalid '--base-url' for Ollama.");
          return 1;
        }
      } else if (rawBaseUrl) {
        io.stderr(
          `Flag '--base-url' is only valid with '--adapter openai_compat', '--adapter anthropic_compat', or '--adapter ollama' (not '${adapterRes.value}').`,
        );
        return 1;
      }

      let rawApiKeyEnv: string | undefined;
      if (flags["api-key-env"] !== undefined) {
        if (!isHttpCompat) {
          io.stderr(
            `Flag '--api-key-env' is only valid with '--adapter openai_compat' or '--adapter anthropic_compat' (not '${adapterRes.value}').`,
          );
          return 1;
        }
        if (typeof flags["api-key-env"] !== "string" || !flags["api-key-env"].trim()) {
          io.stderr(
            "Flag '--api-key-env' must be an environment variable name matching ^[A-Za-z_][A-Za-z0-9_]*$ (never pass a raw API key).",
          );
          return 1;
        }
        try {
          rawApiKeyEnv = assertSafeApiKeyEnvVarName(flags["api-key-env"]);
        } catch (err) {
          io.stderr(err instanceof Error ? err.message : String(err));
          return 1;
        }
      }

      let apiKeySecretRef: string | undefined;
      if (flags["api-key-secret"] !== undefined) {
        if (!isHttpCompat) {
          io.stderr(
            `Flag '--api-key-secret' is only valid with '--adapter openai_compat' or '--adapter anthropic_compat' (not '${adapterRes.value}').`,
          );
          return 1;
        }
        if (typeof flags["api-key-secret"] !== "string" || !flags["api-key-secret"].trim()) {
          io.stderr("Flag '--api-key-secret' must be a non-empty vault secret name.");
          return 1;
        }
        try {
          apiKeySecretRef = assertSafeSecretName(flags["api-key-secret"]);
        } catch (err) {
          io.stderr(err instanceof Error ? err.message : String(err));
          return 1;
        }
      }

      if (rawApiKeyEnv && apiKeySecretRef) {
        io.stderr("Use either '--api-key-env' or '--api-key-secret', not both.");
        return 1;
      }

      const defaultBilling: AccountBillingKind =
        providerRes.value === "local" || isOllama
          ? "local_free"
          : isCli
            ? "subscription"
            : "api_payg";
      const billingRes = validateEnumFlag(
        flags.billing,
        VALID_BILLING_KINDS,
        "billing",
        defaultBilling,
      );
      if (!billingRes.ok) {
        io.stderr(billingRes.error);
        return 1;
      }
      const billingKind = billingRes.value;
      const zdr = flags["zero-retention"] === true || isOllama;
      const isAntigravity = providerRes.value === "antigravity" || adapterRes.value === "agy_cli";

      const record: AccountRecord = {
        id,
        label: typeof flags.label === "string" ? flags.label : id,
        provider: providerRes.value,
        planName:
          typeof flags.plan === "string"
            ? flags.plan
            : isOllama
              ? "ollama-local"
              : isCli
                ? `${providerRes.value}-subscription`
                : billingKind,
        billingKind,
        adapterKind: adapterRes.value,
        vaultDir: isCli ? id : undefined,
        ...(isAntigravity
          ? {
              quotaPools: {
                gemini: { label: "Gemini Models", modelPatterns: ["gemini-*"] },
                "3p": { label: "Claude and GPT models", modelPatterns: ["claude-*", "gpt-*"] },
              },
            }
          : {}),
        baseUrl: validatedBaseUrl,
        apiKeyEnvVar: rawApiKeyEnv,
        ...(apiKeySecretRef ? { apiKeySecretRef } : {}),
        models,
        // Codex refreshes one auth.json per login; OpenAI advises against sharing it across jobs.
        maxConcurrency: adapterRes.value === "codex_cli" ? 1 : isOllama ? 4 : 2,
        activeTasks: 0,
        minPacingMs: isCli ? 1200 : 0,
        zeroDataRetention: zdr,
        allowedTrustTiers: zdr ? ["public", "private", "regulated"] : ["public", "private"],
        health: "healthy",
        reliabilityScore: 0.98,
        quota: {
          capturedAt: new Date(nowMs).toISOString(),
          source:
            adapterRes.value === "mock"
              ? "mock"
              : isOllama
                ? "local_telemetry"
                : isCli
                  ? "cli_rpc"
                  : "manual",
          windows: [],
        },
      };

      store.initDirs();
      let totalAccounts = 0;
      let caseClash: string | undefined;
      try {
        await withVaultLock(
          store.locksDir,
          "pool-state",
          async () => {
            const saved = store.loadPool();
            // On a case-insensitive disk "Work" and "work" would share one login directory.
            caseClash = saved.some((a) => a.id === id)
              ? undefined
              : saved.find((a) => a.id.toLowerCase() === id.toLowerCase())?.id;
            if (caseClash) return;
            const pool = saved.filter((a) => a.id !== id);
            pool.push(record);
            totalAccounts = pool.length;
            store.savePool(pool);
          },
          { timeoutMs: 5_000 },
        );
        if (caseClash) {
          io.stderr(
            `Account '${caseClash}' already exists. Choose an id that differs by more than case.`,
          );
          return 1;
        }
        await new AuthBroker({ lockDir: store.locksDir }).resetAccountsInStore(
          store,
          [record.id],
          Date.now(),
        );
      } catch (err) {
        io.stderr(err instanceof Error ? err.message : String(err));
        return 1;
      }

      if (asJson) {
        io.stdout(JSON.stringify({ added: record, totalAccounts }, null, 2));
      } else {
        io.stdout(
          `Registered account '${record.id}' (${record.adapterKind}, models=${record.models.join(",")}, zdr=${String(record.zeroDataRetention)}) in ${store.poolPath}`,
        );
      }
      return 0;
    }

    if (sub === "remove") {
      const rawId = positionals[2] ?? (typeof flags.id === "string" ? flags.id : "");
      let accountId: string;
      try {
        accountId = assertSafeAccountId(rawId);
      } catch (err) {
        io.stderr(err instanceof Error ? err.message : "Usage: headrace pool remove <accountId>");
        return 1;
      }
      store.initDirs();
      let removed = false;
      let remaining = 0;
      try {
        await withVaultLock(
          store.locksDir,
          "pool-state",
          async () => {
            const pool = store.loadPool();
            const next = pool.filter((a) => a.id !== accountId);
            removed = next.length < pool.length;
            remaining = next.length;
            if (removed) {
              store.savePool(next);
            }
          },
          { timeoutMs: 5_000 },
        );
        if (!removed) {
          io.stderr(`Account '${accountId}' not found in ${store.poolPath}.`);
          return 1;
        }
        await new AuthBroker({ lockDir: store.locksDir }).resetAccountsInStore(
          store,
          [accountId],
          Date.now(),
        );
      } catch (err) {
        io.stderr(err instanceof Error ? err.message : String(err));
        return 1;
      }
      if (asJson) {
        io.stdout(JSON.stringify({ removed: accountId, remainingAccounts: remaining }, null, 2));
      } else {
        io.stdout(
          `Removed account '${accountId}' from ${store.poolPath} (${remaining} remaining).`,
        );
      }
      return 0;
    }

    if (sub === "enable" || sub === "disable" || sub === "reset-health") {
      const rawId = positionals[2] ?? (typeof flags.id === "string" ? flags.id : "");
      let accountId: string;
      try {
        accountId = assertSafeAccountId(rawId);
      } catch (err) {
        io.stderr(err instanceof Error ? err.message : `Usage: headrace pool ${sub} <accountId>`);
        return 1;
      }
      store.initDirs();
      let updatedAccount: AccountRecord | undefined;
      let updatedPool: AccountRecord[] = [];
      try {
        await withVaultLock(
          store.locksDir,
          "pool-state",
          async () => {
            const pool = store.loadPool();
            const target = pool.find((a) => a.id === accountId);
            if (!target) return;
            if (sub === "disable") {
              target.health = "disabled";
              target.cooldownUntil = undefined;
              target.lastHealthMessage = "Disabled by operator";
            } else if (sub === "enable") {
              target.health = "healthy";
              target.cooldownUntil = undefined;
              target.lastHealthMessage = undefined;
              target.unsupportedModels = undefined;
              target.reliabilityScore = Math.max(
                Number.isFinite(target.reliabilityScore) ? target.reliabilityScore : 0.98,
                0.95,
              );
            } else if (sub === "reset-health") {
              if (target.health !== "disabled") {
                target.health = "healthy";
              }
              target.cooldownUntil = undefined;
              target.lastHealthMessage = undefined;
              target.unsupportedModels = undefined;
              target.reliabilityScore = Math.max(
                Number.isFinite(target.reliabilityScore) ? target.reliabilityScore : 0.98,
                0.95,
              );
            }
            store.savePool(pool);
            updatedAccount = target;
            updatedPool = pool;
          },
          { timeoutMs: 5_000 },
        );
        if (!updatedAccount) {
          io.stderr(`Account '${accountId}' not found in ${store.poolPath}.`);
          return 1;
        }
        if (sub === "enable" || sub === "reset-health") {
          await new AuthBroker({ lockDir: store.locksDir }).resetAccountsInStore(
            store,
            [accountId],
            Date.now(),
          );
        } else if (sub === "disable") {
          try {
            const syncNow = Date.now();
            const syncPool = structuredClone(updatedPool);
            const syncBroker = new AuthBroker({ lockDir: store.locksDir });
            const syncTraj = new QuotaTrajectoryTracker();
            try {
              syncBroker.loadFromStore(store, syncPool, syncTraj, syncNow);
            } catch {
              // Ignore unreadable auth-state.
            }
            const syncTarget = syncPool.find((a) => a.id === accountId);
            if (syncTarget) {
              syncBroker.markAccountDisabled(syncTarget, syncNow);
              await syncBroker.saveToStore(store, syncPool, syncTraj, syncNow);
            }
          } catch {
            // Best-effort auth-state sync; pool.json already persisted disabled state.
          }
        }
      } catch (err) {
        io.stderr(err instanceof Error ? err.message : String(err));
        return 1;
      }
      if (asJson) {
        io.stdout(
          JSON.stringify(
            { action: sub, accountId, health: updatedAccount.health, poolPath: store.poolPath },
            null,
            2,
          ),
        );
      } else {
        io.stdout(`Account '${accountId}' updated via '${sub}' (health=${updatedAccount.health}).`);
      }
      return 0;
    }

    if (sub === "quota") {
      const rawId = positionals[2] ?? (typeof flags.id === "string" ? flags.id : "");
      let accountId: string;
      try {
        accountId = assertSafeAccountId(rawId);
      } catch (err) {
        io.stderr(
          err instanceof Error
            ? err.message
            : "Usage: headrace pool quota <accountId> --window <kind> --remaining <0..100> [--resets-in <3d|4h30m>]",
        );
        return 1;
      }
      const hasClearWindowFlag = flags["clear-window"] !== undefined;
      const clearWindowRaw =
        typeof flags["clear-window"] === "string" ? flags["clear-window"].trim() : "";
      if (hasClearWindowFlag) {
        if (!clearWindowRaw || !VALID_QUOTA_WINDOW_KINDS.has(clearWindowRaw as QuotaWindowKind)) {
          io.stderr(
            `Invalid '--clear-window' value '${String(flags["clear-window"])}'. Allowed: ${[...VALID_QUOTA_WINDOW_KINDS].join(", ")}.`,
          );
          return 1;
        }
        if (
          flags.window !== undefined ||
          flags.remaining !== undefined ||
          flags["resets-in"] !== undefined ||
          flags["resets-at"] !== undefined
        ) {
          io.stderr("Do not combine '--clear-window' with '--window'/'--remaining'/'--resets-*'.");
          return 1;
        }
      } else {
        if (
          typeof flags.window !== "string" ||
          !VALID_QUOTA_WINDOW_KINDS.has(flags.window.trim() as QuotaWindowKind)
        ) {
          io.stderr(`Flag '--window' is required (${[...VALID_QUOTA_WINDOW_KINDS].join(", ")}).`);
          return 1;
        }
        if (
          typeof flags.remaining !== "string" ||
          !/^\d+(?:\.\d+)?$/.test(flags.remaining.trim())
        ) {
          io.stderr("Flag '--remaining' is required and must be a percentage in 0..100.");
          return 1;
        }
      }

      const remainingPercent =
        typeof flags.remaining === "string" ? Number(flags.remaining.trim()) : undefined;
      if (
        remainingPercent !== undefined &&
        (!Number.isFinite(remainingPercent) || remainingPercent < 0 || remainingPercent > 100)
      ) {
        io.stderr("Flag '--remaining' must be a number in 0..100.");
        return 1;
      }

      store.initDirs();
      let updatedAccount: AccountRecord | undefined;
      let updatedPool: AccountRecord[] = [];
      let cleared = false;
      let effectiveUpdateNow = Date.now();
      try {
        const diskAuth = store.loadAuthState();
        const diskResetTs = diskAuth?.resetAtMs?.[accountId];
        effectiveUpdateNow =
          typeof diskResetTs === "number" && Number.isFinite(diskResetTs)
            ? Math.max(Date.now(), diskResetTs + 1)
            : Date.now();
      } catch {
        // Ignore unreadable auth-state before lock.
      }
      try {
        await withVaultLock(
          store.locksDir,
          "pool-state",
          async () => {
            const pool = store.loadPool();
            const target = pool.find((a) => a.id === accountId);
            if (!target) return;
            const updateNow = Math.max(Date.now(), effectiveUpdateNow);
            effectiveUpdateNow = updateNow;
            if (hasClearWindowFlag) {
              const res = removeAccountQuotaWindow(
                target,
                clearWindowRaw as QuotaWindowKind,
                updateNow,
              );
              target.quota = res.snapshot;
              cleared = res.removed;
            } else {
              target.quota = upsertAccountQuotaWindow(
                target,
                {
                  kind: (flags.window as string).trim() as QuotaWindowKind,
                  remainingPercent,
                  resetsIn:
                    typeof flags["resets-in"] === "string" ? flags["resets-in"].trim() : undefined,
                  resetsAt:
                    typeof flags["resets-at"] === "string" ? flags["resets-at"].trim() : undefined,
                },
                updateNow,
              );
            }
            store.savePool(pool);
            updatedAccount = structuredClone(target);
            updatedPool = structuredClone(pool);
          },
          { timeoutMs: 5_000 },
        );
      } catch (err) {
        io.stderr(err instanceof Error ? err.message : String(err));
        return 1;
      }

      if (!updatedAccount) {
        io.stderr(`Account '${accountId}' not found in ${store.poolPath}.`);
        return 1;
      }

      if (hasClearWindowFlag) {
        try {
          const authBroker = new AuthBroker({ lockDir: store.locksDir });
          const authCleared = await authBroker.clearQuotaWindowInStore(
            store,
            accountId,
            clearWindowRaw as QuotaWindowKind,
            effectiveUpdateNow,
          );
          if (authCleared) cleared = true;
        } catch (err) {
          io.stderr(err instanceof Error ? err.message : String(err));
          return 1;
        }
      } else {
        try {
          const authBroker = new AuthBroker({ lockDir: store.locksDir });
          const trajectoryTracker = new QuotaTrajectoryTracker();
          const syncPool = structuredClone(updatedPool);
          try {
            authBroker.loadFromStore(store, syncPool, trajectoryTracker, effectiveUpdateNow);
          } catch {
            // Ignore unreadable auth-state.
          }
          const targetKind = (flags.window as string).trim() as QuotaWindowKind;
          const freshWin = updatedAccount.quota.windows.find((w) => w.kind === targetKind);
          const syncTarget = syncPool.find((a) => a.id === accountId);
          if (syncTarget && freshWin) {
            syncTarget.quota = {
              ...syncTarget.quota,
              capturedAt: updatedAccount.quota.capturedAt,
              windows: [
                ...syncTarget.quota.windows.filter((w) => w.kind !== targetKind),
                { ...freshWin },
              ],
            };
            trajectoryTracker.recordSnapshot(
              accountId,
              { ...updatedAccount.quota, windows: [{ ...freshWin }] },
              effectiveUpdateNow,
            );
          }
          await authBroker.saveToStore(store, syncPool, trajectoryTracker, effectiveUpdateNow);
        } catch {
          // Best-effort trajectory persistence.
        }
      }

      const urgency = computeAccountSpilloverUrgency(updatedAccount, effectiveUpdateNow);
      if (asJson) {
        io.stdout(
          JSON.stringify(
            {
              accountId,
              ...(hasClearWindowFlag ? { clearedWindow: clearWindowRaw, removed: cleared } : {}),
              quota: updatedAccount.quota,
              spilloverUrgency: urgency.score,
              windowUrgencies: urgency.metrics,
            },
            null,
            2,
          ),
        );
      } else if (hasClearWindowFlag) {
        io.stdout(
          cleared
            ? `Cleared '${clearWindowRaw}' quota window on '${accountId}'.`
            : `Account '${accountId}' had no '${clearWindowRaw}' quota window.`,
        );
      } else {
        io.stdout(
          `Updated '${accountId}' quota (${String(flags.window)}: ${remainingPercent}% remaining, spilloverUrgency=${urgency.score.toFixed(2)}).`,
        );
      }
      return 0;
    }

    if (sub === "probe") {
      const pool = store.loadPool();
      if (pool.length === 0) {
        io.stderr(
          "No accounts configured in pool.json. Add accounts via 'headrace pool add' first.",
        );
        return 1;
      }
      const registry = new AdapterRegistry(undefined, { headraceHome: homeOverride });
      const authBroker = new AuthBroker({ lockDir: store.locksDir });
      const trajectoryTracker = new QuotaTrajectoryTracker();
      try {
        authBroker.loadFromStore(store, pool, trajectoryTracker, nowMs);
      } catch {
        // Ignore unreadable auth-state.
      }
      const results: Array<{
        accountId: string;
        ok: boolean;
        windows?: number;
        authExpired?: boolean;
        error?: string;
      }> = [];
      const probedUpdates = new Map<
        string,
        { quota?: AccountRecord["quota"]; lastProbedAt: string }
      >();

      for (const account of pool) {
        if (account.health === "disabled") continue;
        try {
          const probe = await registry.probeQuota(account);
          if (probe.ok) {
            const doneMs = Date.now();
            const probedIso = new Date(doneMs).toISOString();
            if (probe.quota.windows.length > 0) {
              account.quota = mergeQuotaSnapshot(account.quota, probe.quota);
              trajectoryTracker.recordSnapshot(account.id, probe.quota, doneMs);
            }
            account.lastProbedAt = probedIso;
            probedUpdates.set(account.id, {
              ...(probe.quota.windows.length > 0 ? { quota: probe.quota } : {}),
              lastProbedAt: probedIso,
            });
            results.push({ accountId: account.id, ok: true, windows: probe.quota.windows.length });
          } else {
            const isAuthExpired =
              classifyProviderError({
                accountId: account.id,
                provider: account.provider,
                message: probe.error,
              }) === "auth_expired";
            if (isAuthExpired && account.health !== "auth_expired") {
              authBroker.recordError(
                account,
                {
                  accountId: account.id,
                  provider: account.provider,
                  message: probe.error,
                },
                Date.now(),
              );
            }
            results.push({
              accountId: account.id,
              ok: false,
              ...(isAuthExpired ? { authExpired: true } : {}),
              error: probe.error,
            });
          }
        } catch (err) {
          results.push({
            accountId: account.id,
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }

      // Selectively merge ONLY newly probed quota + lastProbedAt onto a freshly loaded pool.json
      // under lock so transient runtime auth-state lockouts are never baked into pool.json and
      // concurrent `auth login` / `pool add` edits are never clobbered.
      if (probedUpdates.size > 0 && fs.existsSync(store.poolPath)) {
        try {
          store.initDirs();
          await withVaultLock(
            store.locksDir,
            "pool-state",
            async () => {
              if (!fs.existsSync(store.poolPath)) return;
              const diskPool = store.loadPool();
              if (diskPool.length === 0) return;
              let changed = false;
              for (const [accId, update] of probedUpdates) {
                const target = diskPool.find((a) => a.id === accId);
                if (!target) continue;
                if (update.quota) {
                  const merged = mergeQuotaSnapshot(target.quota, update.quota);
                  if (merged !== target.quota) {
                    target.quota = merged;
                    changed = true;
                  }
                }
                const prevMs = target.lastProbedAt ? Date.parse(target.lastProbedAt) : Number.NaN;
                const nextMs = Date.parse(update.lastProbedAt);
                if (!Number.isFinite(prevMs) || (Number.isFinite(nextMs) && nextMs >= prevMs)) {
                  target.lastProbedAt = update.lastProbedAt;
                  changed = true;
                }
              }
              if (changed) {
                store.savePool(diskPool);
              }
            },
            { timeoutMs: 5_000 },
          );
        } catch {
          // Best-effort pool state save.
        }
      }
      try {
        await authBroker.saveToStore(store, pool, trajectoryTracker, Date.now());
      } catch {
        // Best-effort auth-state persistence.
      }
      if (asJson) {
        io.stdout(JSON.stringify({ probedAt: new Date().toISOString(), results }, null, 2));
      } else {
        for (const r of results) {
          io.stdout(
            r.ok
              ? `✓ ${r.accountId}: refreshed (${r.windows ?? 0} windows)`
              : `· ${r.accountId}: ${r.error}`,
          );
        }
      }
      return 0;
    }

    if (sub === "trajectories") {
      const { pool, trajectoryTracker } = loadHydratedPoolContext(store, nowMs);
      const trajectories = trajectoryTracker.forecastPool(pool, nowMs);
      const summary = summarizePoolSpillover(pool, nowMs, trajectories);
      if (asJson) {
        io.stdout(
          JSON.stringify(
            { capturedAt: new Date(nowMs).toISOString(), summary, trajectories },
            null,
            2,
          ),
        );
        return 0;
      }
      io.stdout(`HEADRACE QUOTA BURN TRAJECTORIES (${pool.length} accounts)`);
      io.stdout("─".repeat(96));
      for (const acc of pool) {
        const forecast = trajectories[acc.id];
        const wins = forecast ? Object.values(forecast.windows) : [];
        if (wins.length === 0) {
          io.stdout(`  • ${acc.id.padEnd(20)} (${acc.billingKind}) — no rolling quota windows`);
          continue;
        }
        const parts = wins.map((w) => {
          if (!w) return "";
          const ratePct = (w.burnRateFractionPerHour * 100).toFixed(2);
          const projPct = Math.round(w.projectedRemainingAtReset * 100);
          const eta =
            w.projectedExhaustionMs !== null
              ? ` eta=${(w.projectedExhaustionMs / 3_600_000).toFixed(1)}h`
              : "";
          return `${w.kind}: ${w.trajectoryState} (burn=${ratePct}%/h, projLeft=${projPct}%${eta})`;
        });
        io.stdout(`  • ${acc.id.padEnd(20)} ${parts.filter(Boolean).join(" | ")}`);
      }
      return 0;
    }

    if (sub === "status") {
      const { pool, trajectoryTracker } = loadHydratedPoolContext(store, nowMs);
      const trajectories = trajectoryTracker.forecastPool(pool, nowMs);
      const summary = summarizePoolSpillover(pool, nowMs, trajectories);
      const rows = pool.map((account) => {
        const spillover = computeAccountSpilloverUrgency(account, nowMs, trajectories[account.id]);
        return { account, spillover, trajectory: trajectories[account.id] };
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

  if (cmd === "connect") {
    const rawTarget = (positionals[1] ?? "all").trim().toLowerCase();
    if (!VALID_CONNECT_TARGETS.has(rawTarget as ClientConnectTarget)) {
      io.stderr(
        `Invalid connect target '${rawTarget}'. Allowed: ${[...VALID_CONNECT_TARGETS].join(", ")}.`,
      );
      return 1;
    }
    const rawUrl = typeof flags.url === "string" ? flags.url.trim() : "http://127.0.0.1:7842";
    let safeUrl: string;
    try {
      const parsedUrl = validateUpstreamBaseUrl(rawUrl);
      safeUrl = `${parsedUrl.origin}${parsedUrl.pathname.replace(/\/+$/, "")}`;
    } catch (err) {
      io.stderr(err instanceof Error ? err.message : "Invalid '--url'.");
      return 1;
    }
    const explicitRequireAuth =
      flags["require-auth"] === true ? true : flags["require-auth"] === false ? false : undefined;
    const effectiveHome = resolveHeadraceHome(homeOverride);
    const explicitHome = homeOverride ?? process.env.HEADRACE_HOME;
    const snippets = buildClientConnectSnippets({
      gatewayUrl: safeUrl,
      target: rawTarget as ClientConnectTarget,
      requireAuth: explicitRequireAuth,
      headraceHome: effectiveHome,
      ...(explicitHome &&
      !fs.existsSync(path.join(path.resolve(explicitHome), "vault", "gateway-auth.token")) &&
      !fs.existsSync(path.join(path.resolve(explicitHome), "vault", "gateway.token"))
        ? { tokenFilePath: path.join(path.resolve(explicitHome), "vault", "gateway.token") }
        : {}),
    });
    const requireAuth = snippets[0]?.requireAuth ?? explicitRequireAuth === true;
    if (asJson) {
      io.stdout(JSON.stringify({ gatewayUrl: safeUrl, requireAuth, snippets }, null, 2));
      return 0;
    }
    for (const s of snippets) {
      io.stdout(`=== ${s.title} ===`);
      io.stdout(s.snippet);
      io.stdout(`# ${s.notes}`);
      io.stdout("");
    }
    return 0;
  }

  if (cmd === "ping") {
    const rawUrl = typeof flags.url === "string" ? flags.url.trim() : "http://127.0.0.1:7842";
    let baseUrl: string;
    try {
      const parsedUrl = validateUpstreamBaseUrl(rawUrl);
      baseUrl = `${parsedUrl.origin}${parsedUrl.pathname.replace(/\/+$/, "")}`;
    } catch (err) {
      io.stderr(err instanceof Error ? err.message : "Invalid '--url'.");
      return 1;
    }
    let bearerToken: string | undefined;
    if (typeof flags["auth-token-file"] === "string") {
      try {
        bearerToken = readGatewayTokenFile(flags["auth-token-file"]);
      } catch (err) {
        io.stderr(err instanceof Error ? err.message : String(err));
        return 1;
      }
    } else if (process.env.HEADRACE_GATEWAY_TOKEN?.trim()) {
      bearerToken = process.env.HEADRACE_GATEWAY_TOKEN.trim();
    }
    if (bearerToken && !/^[\x21-\x7e]+$/.test(bearerToken)) {
      io.stderr("Gateway auth token contains invalid header characters.");
      return 1;
    }
    const scrubBearer = (text: string): string =>
      bearerToken ? text.split(bearerToken).join("[REDACTED]") : text;

    const started = Date.now();
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5_000);
      let res: Response;
      let rawHealthText: string;
      try {
        res = await fetch(`${baseUrl}/health`, {
          method: "GET",
          headers: {
            accept: "application/json",
            ...(bearerToken ? { authorization: `Bearer ${bearerToken}` } : {}),
          },
          redirect: "error",
          signal: controller.signal,
        });
        rawHealthText = await readBoundedResponseText(res, 64 * 1024);
      } finally {
        clearTimeout(timer);
      }
      const latencyMs = Date.now() - started;
      let body: Record<string, unknown> | null = null;
      try {
        const parsedBody = JSON.parse(rawHealthText) as unknown;
        if (parsedBody && typeof parsedBody === "object" && !Array.isArray(parsedBody)) {
          body = parsedBody as Record<string, unknown>;
        }
      } catch {
        body = null;
      }
      if (!res.ok) {
        const errMsg = scrubBearer(
          body && typeof body.error === "string" ? body.error : `HTTP ${res.status}`,
        );
        if (asJson) {
          io.stdout(
            JSON.stringify(
              { ok: false, url: baseUrl, status: res.status, latencyMs, error: errMsg },
              null,
              2,
            ),
          );
        } else {
          io.stderr(`Gateway ping failed (${baseUrl}, HTTP ${res.status}): ${errMsg}`);
        }
        return 1;
      }
      if (!body || body.service !== "headrace-gateway" || body.status !== "ok") {
        const errMsg = `Endpoint at ${baseUrl}/health did not return a valid Headrace gateway health payload.`;
        if (asJson) {
          io.stdout(
            JSON.stringify(
              { ok: false, url: baseUrl, status: res.status, latencyMs, error: errMsg },
              null,
              2,
            ),
          );
        } else {
          io.stderr(errMsg);
        }
        return 1;
      }
      if (asJson) {
        io.stdout(JSON.stringify({ ok: true, url: baseUrl, latencyMs, health: body }, null, 2));
      } else {
        const ver = typeof body?.version === "string" ? body.version : "unknown";
        const accs = typeof body?.accounts === "number" ? body.accounts : 0;
        const ws = typeof body?.hiveWorkspaces === "number" ? body.hiveWorkspaces : 0;
        io.stdout(
          `Headrace gateway OK (${baseUrl}, v${ver}, ${latencyMs}ms, accounts=${accs}, hiveWorkspaces=${ws})`,
        );
      }
      return 0;
    } catch (err) {
      const msg = scrubBearer(err instanceof Error ? err.message : String(err));
      if (asJson) {
        io.stdout(JSON.stringify({ ok: false, url: baseUrl, error: msg }, null, 2));
      } else {
        io.stderr(`Failed to reach Headrace gateway at ${baseUrl}: ${msg}`);
      }
      return 1;
    }
  }

  if (cmd === "ask") {
    const prompt = positionals.slice(1).join(" ").trim();
    if (!prompt) {
      io.stderr('Please provide a prompt: headrace ask "<prompt>" [--preset drain_first]');
      return 1;
    }

    const explicitClass = flags.class !== undefined;
    const explicitPreset = flags.preset !== undefined;
    const taskClassRes = validateEnumFlag(
      flags.class,
      VALID_TASK_CLASSES,
      "class",
      "backend_implementation",
    );
    if (!taskClassRes.ok) {
      io.stderr(taskClassRes.error);
      return 1;
    }
    const presetRes = validateEnumFlag(flags.preset, VALID_PRESETS, "preset", "balanced");
    if (!presetRes.ok) {
      io.stderr(presetRes.error);
      return 1;
    }
    const weightRes = validateEnumFlag(flags.weight, VALID_WEIGHTS, "weight", "medium");
    if (!weightRes.ok) {
      io.stderr(weightRes.error);
      return 1;
    }
    const trustRes = validateEnumFlag(flags.trust, VALID_TRUST_TIERS, "trust", "private");
    if (!trustRes.ok) {
      io.stderr(trustRes.error);
      return 1;
    }

    let parsedModel: ReturnType<typeof parseVirtualModelAlias>;
    try {
      parsedModel = parseVirtualModelAlias(
        typeof flags.model === "string" ? flags.model : undefined,
      );
    } catch (err) {
      io.stderr(err instanceof Error ? err.message : "Invalid '--model'.");
      return 1;
    }

    const effectiveTaskClass = explicitClass
      ? taskClassRes.value
      : (parsedModel.taskClass ?? taskClassRes.value);
    const effectivePreset = explicitPreset
      ? presetRes.value
      : (parsedModel.preset ?? presetRes.value);
    const requireZeroDataRetention = flags["zero-retention"] === true;
    const stream = flags.stream === true;

    let compiledPrompt = prompt;
    let hiveContextRecordIds: string[] = [];
    if (flags["with-hive"] === true) {
      let wsId: string;
      try {
        wsId = resolveCliWorkspace(flags);
      } catch (err) {
        io.stderr(err instanceof Error ? err.message : String(err));
        return 1;
      }
      const hiveStore = new HiveMemoryStore(store);
      const allowZdrRecords = requireZeroDataRetention || trustRes.value === "regulated";
      const hits = hiveStore.query({
        workspaceId: wsId,
        query: prompt,
        maxTrustTier: trustRes.value,
        allowZeroDataRetention: allowZdrRecords,
        includeQuarantined: false,
        limit: 8,
      });
      if (hits.length > 0) {
        const packet = compileStageContext({
          goal: prompt,
          stage: {
            id: "ask",
            title: "Direct CLI Prompt",
            description: prompt,
            taskClass: effectiveTaskClass,
          },
          trustTier: trustRes.value,
          accountZeroDataRetention: allowZdrRecords,
          dependencies: [],
          hiveHits: hits,
        });
        compiledPrompt = packet.prompt;
        hiveContextRecordIds = packet.includedRecordIds;
      }
    }

    // Gateway dispatch mode (`--gateway <url>`)
    if (typeof flags.gateway === "string") {
      let gwUrl: string;
      try {
        const parsedUrl = validateUpstreamBaseUrl(flags.gateway.trim());
        gwUrl = `${parsedUrl.origin}${parsedUrl.pathname.replace(/\/+$/, "")}`;
      } catch (err) {
        io.stderr(err instanceof Error ? err.message : "Invalid '--gateway' URL.");
        return 1;
      }
      let bearerToken: string | undefined;
      if (typeof flags["auth-token-file"] === "string") {
        try {
          bearerToken = readGatewayTokenFile(flags["auth-token-file"]);
        } catch (err) {
          io.stderr(err instanceof Error ? err.message : String(err));
          return 1;
        }
      } else if (process.env.HEADRACE_GATEWAY_TOKEN?.trim()) {
        bearerToken = process.env.HEADRACE_GATEWAY_TOKEN.trim();
      }
      if (bearerToken && !/^[\x21-\x7e]+$/.test(bearerToken)) {
        io.stderr("Gateway auth token contains invalid header characters.");
        return 1;
      }
      const scrubBearer = (text: string): string =>
        bearerToken ? text.split(bearerToken).join("[REDACTED]") : text;

      const modelToSend =
        typeof flags.model === "string" && flags.model.trim()
          ? flags.model.trim()
          : `headrace/${effectivePreset}`;
      const explicitTaskClassHeader = explicitClass ? taskClassRes.value : parsedModel.taskClass;

      try {
        const gwResult = await withSigintAbort(async (signal) => {
          const res = await fetch(`${gwUrl}/v1/chat/completions`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              ...(explicitTaskClassHeader
                ? { "x-headrace-task-class": explicitTaskClassHeader }
                : {}),
              "x-headrace-preset": effectivePreset,
              "x-headrace-weight": weightRes.value,
              "x-headrace-trust-tier": trustRes.value,
              "x-headrace-zero-retention": String(requireZeroDataRetention),
              ...(bearerToken ? { authorization: `Bearer ${bearerToken}` } : {}),
            },
            body: JSON.stringify({
              model: modelToSend,
              stream,
              messages: [{ role: "user", content: compiledPrompt }],
            }),
            redirect: "error",
            signal,
          });

          const accountId = res.headers.get("x-headrace-account") ?? undefined;
          const modelId = res.headers.get("x-headrace-model") ?? undefined;
          const responseTaskClass = res.headers.get("x-headrace-task-class") ?? effectiveTaskClass;
          const score = res.headers.get("x-headrace-score") ?? undefined;
          const spilloverUrgency = res.headers.get("x-headrace-spillover-urgency") ?? undefined;

          if (!res.ok) {
            const errText = scrubBearer(
              (await readBoundedResponseText(res, 16 * 1024).catch(() => "")).slice(0, 500),
            );
            return { ok: false as const, error: `Gateway error (HTTP ${res.status}): ${errText}` };
          }

          let content = "";
          let streamedToStdout = false;
          const writeStreamChunk = io.stdoutRaw;
          if (stream && res.body) {
            const reader = res.body.getReader();
            const decoder = new TextDecoder();
            let buf = "";
            let totalBytes = 0;
            let currentEvent = "";
            let streamError: string | undefined;
            let lastChunkEndedWithNewline = false;
            const MAX_GW_STREAM_BYTES = 8 * 1024 * 1024;
            const handleLine = (rawLine: string) => {
              const line = rawLine.trim();
              if (!line) {
                currentEvent = "";
                return;
              }
              if (line.startsWith("event:")) {
                currentEvent = line.slice(6).trim();
                return;
              }
              if (!line.startsWith("data:")) return;
              const payload = line.slice(5).trim();
              if (!payload || payload === "[DONE]") return;
              try {
                const chunk = JSON.parse(payload) as {
                  type?: unknown;
                  error?: { message?: unknown } | string;
                  choices?: Array<{ delta?: { content?: unknown } }>;
                };
                if (currentEvent === "error" || chunk.type === "error" || chunk.error) {
                  const errMsg =
                    typeof chunk.error === "string"
                      ? chunk.error
                      : chunk.error && typeof chunk.error.message === "string"
                        ? chunk.error.message
                        : payload;
                  streamError = scrubBearer(String(errMsg || "Gateway stream interrupted."));
                  return;
                }
                const delta = chunk.choices?.[0]?.delta?.content;
                if (typeof delta === "string" && delta) {
                  content += delta;
                  if (!asJson && writeStreamChunk) {
                    streamedToStdout = true;
                    lastChunkEndedWithNewline = delta.endsWith("\n");
                    writeStreamChunk(delta);
                  }
                }
              } catch {
                if (currentEvent === "error") {
                  streamError = scrubBearer(payload);
                }
              }
            };
            try {
              while (true) {
                if (signal.aborted) {
                  await reader.cancel().catch(() => {});
                  return { ok: false as const, error: "Aborted by caller." };
                }
                const { value, done } = await reader.read();
                if (done) break;
                if (value) {
                  totalBytes += value.byteLength;
                  if (totalBytes > MAX_GW_STREAM_BYTES) {
                    await reader.cancel().catch(() => {});
                    throw new Error("Gateway stream exceeded 8 MiB limit.");
                  }
                  buf += decoder.decode(value, { stream: true });
                  const lines = buf.split("\n");
                  buf = lines.pop() ?? "";
                  for (const line of lines) handleLine(line);
                }
              }
              buf += decoder.decode();
              if (buf.trim()) handleLine(buf);
            } catch (err) {
              if (signal.aborted) {
                await reader.cancel().catch(() => {});
                return { ok: false as const, error: "Aborted by caller." };
              }
              throw err;
            } finally {
              reader.releaseLock();
              if (streamedToStdout && !lastChunkEndedWithNewline && writeStreamChunk) {
                writeStreamChunk("\n");
              }
            }
            if (streamError) {
              return { ok: false as const, error: `Gateway stream error: ${streamError}` };
            }
          } else {
            const rawText = await readBoundedResponseText(res, 8 * 1024 * 1024);
            const json = JSON.parse(rawText) as {
              choices?: Array<{ message?: { content?: string } }>;
            };
            content = json.choices?.[0]?.message?.content ?? "";
          }

          return {
            ok: true as const,
            accountId,
            modelId,
            responseTaskClass,
            score,
            spilloverUrgency,
            content,
            streamedToStdout,
          };
        }, io.signal);

        if (!gwResult.ok) {
          io.stderr(gwResult.error);
          return 1;
        }

        if (asJson) {
          io.stdout(
            JSON.stringify(
              {
                viaGateway: gwUrl,
                streamed: stream,
                accountId: gwResult.accountId,
                modelId: gwResult.modelId,
                preset: effectivePreset,
                taskClass: gwResult.responseTaskClass,
                score: gwResult.score,
                spilloverUrgency: gwResult.spilloverUrgency,
                hiveContextRecordIds,
                content: gwResult.content,
              },
              null,
              2,
            ),
          );
        } else {
          if (!gwResult.streamedToStdout) {
            io.stdout(gwResult.content);
          }
          io.stdout(
            `[headrace gateway: ${gwResult.accountId ?? "?"}/${gwResult.modelId ?? "?"} · preset=${effectivePreset} · class=${gwResult.responseTaskClass}${gwResult.score ? ` · score=${gwResult.score}` : ""}${gwResult.spilloverUrgency ? ` · spillover=${gwResult.spilloverUrgency}` : ""}]`,
          );
        }
        return 0;
      } catch (err) {
        io.stderr(scrubBearer(err instanceof Error ? err.message : String(err)));
        return 1;
      }
    }

    // Direct local pool dispatch mode
    const { pool, authBroker, trajectoryTracker, customModels } = loadHydratedPoolContext(
      store,
      nowMs,
    );
    const adapters = new AdapterRegistry(undefined, { headraceHome: homeOverride });
    const pacer = new RequestPacer();
    const quotaReservations = new QuotaReservationBook();
    const attemptedAccounts: string[] = [];
    const maxAttempts = Math.max(1, Math.min(pool.length + 2, 10));
    let lastError = "No eligible account available in pool.";

    try {
      const outcome = await withSigintAbort(async (signal) => {
        for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
          const tickNow = Date.now();
          authBroker.reconcileClock(pool, tickNow);
          const decision = routeTask(
            pool,
            {
              promptSummary: prompt.slice(0, 120),
              taskClass: effectiveTaskClass,
              preset: effectivePreset,
              weight: weightRes.value,
              trustTier: trustRes.value,
              requireZeroDataRetention,
              preferredModel: parsedModel.concreteModel,
              excludeAccountIds: attemptedAccounts,
            },
            {
              nowMs: tickNow,
              observations: store.loadObservations(),
              customModelCatalog: customModels.models,
              customBenchmarkPriors: customModels.benchmarkPriors,
              trajectories: trajectoryTracker.forecastPool(pool, tickNow),
              providerHealthMultipliers: authBroker.getProviderHealthMultipliers(tickNow),
              quotaReservations,
            },
          );
          if (!decision.selected) {
            lastError = decision.explanation;
            return null;
          }
          const selected = decision.selected;
          const account = pool.find((a) => a.id === selected.accountId);
          if (!account) return null;

          account.activeTasks += 1;
          const reservation =
            account.quota.windows.length > 0
              ? quotaReservations.reserveForTaskWeight(
                  account.id,
                  weightRes.value,
                  300_000,
                  tickNow,
                )
              : null;
          let result: Awaited<ReturnType<AdapterRegistry["complete"]>> | null = null;
          let emittedStdoutDelta = false;
          let lastStdoutEndedWithNewline = false;
          const writeStreamChunk = io.stdoutRaw;
          try {
            await pacer.waitForSlot(account, signal);
            if (isAccountUnavailable(account, pool, Date.now())) {
              attemptedAccounts.push(account.id);
              continue;
            }
            if (stream) {
              result = await adapters.completeStream(
                account,
                {
                  model: selected.modelId,
                  messages: [{ role: "user", content: compiledPrompt }],
                },
                {
                  onDelta: (chunk) => {
                    if (!asJson && writeStreamChunk && chunk) {
                      emittedStdoutDelta = true;
                      lastStdoutEndedWithNewline = chunk.endsWith("\n");
                      writeStreamChunk(chunk);
                    }
                  },
                },
                signal,
              );
            } else {
              result = await adapters.complete(
                account,
                {
                  model: selected.modelId,
                  messages: [{ role: "user", content: compiledPrompt }],
                },
                signal,
              );
            }
          } catch (err) {
            if (signal.aborted) {
              lastError = "Aborted by caller.";
              return null;
            }
            const errMsg = err instanceof Error ? err.message : String(err);
            const isUnsupportedAdapter = errMsg.includes("No provider adapter available");
            result = {
              ok: false,
              error: {
                accountId: account.id,
                provider: account.provider,
                modelId: selected.modelId,
                ...(isUnsupportedAdapter ? { localCode: "account_misconfigured" as const } : {}),
                message: errMsg,
              },
            };
          } finally {
            if (reservation) quotaReservations.release(reservation.id);
            account.activeTasks = Math.max(0, account.activeTasks - 1);
            if (emittedStdoutDelta && !lastStdoutEndedWithNewline && writeStreamChunk) {
              writeStreamChunk("\n");
            }
          }

          const completedNow = Date.now();
          if (result?.ok) {
            authBroker.recordSuccess(account, completedNow);
            if (result.response.updatedQuota) {
              account.quota = mergeQuotaSnapshot(account.quota, result.response.updatedQuota);
              trajectoryTracker.recordSnapshot(
                account.id,
                result.response.updatedQuota,
                completedNow,
              );
            }
            const ledgerEntry = buildSpilloverLedgerEntry({
              account,
              modelId: selected.modelId,
              taskClass: effectiveTaskClass,
              promptTokens: result.response.usage.promptTokens,
              completionTokens: result.response.usage.completionTokens,
              nowMs: completedNow,
            });
            try {
              store.appendLedgerEntry(ledgerEntry);
              store.appendAudit({
                timestamp: new Date(completedNow).toISOString(),
                kind: "route",
                summary: `CLI ask routed to ${account.id}/${selected.modelId} (attempt ${attempt})`,
                payload: {
                  accountId: account.id,
                  modelId: selected.modelId,
                  taskClass: effectiveTaskClass,
                  preset: effectivePreset,
                  score: selected.breakdown.totalScore,
                },
              });
            } catch {
              // Telemetry failure should not mask a successful response.
            }
            return {
              account,
              selected,
              decision,
              response: result.response,
              attempts: attempt,
              ledgerEntry,
              streamedToStdout: emittedStdoutDelta,
            };
          }

          if (result && !result.ok) {
            if (result.error.aborted || signal.aborted) {
              lastError = "Aborted by caller.";
              return null;
            }
            const failover = authBroker.recordError(
              account,
              { ...result.error, modelId: result.error.modelId ?? selected.modelId },
              completedNow,
            );
            lastError = failover.summary;
            if (emittedStdoutDelta) {
              // Never silently concatenate a failover response after partial stdout chunks were printed.
              return null;
            }
            if (failover.action === "compact_or_fail_fast") {
              return null;
            }
            if (failover.action !== "reroute_capable_model") {
              attemptedAccounts.push(account.id);
            }
          }
        }
        return null;
      }, io.signal);

      if (!outcome) {
        io.stderr(`Headrace ask failed: ${lastError}`);
        return 1;
      }

      if (asJson) {
        io.stdout(
          JSON.stringify(
            {
              accountId: outcome.account.id,
              accountLabel: outcome.account.label,
              provider: outcome.account.provider,
              modelId: outcome.selected.modelId,
              preset: effectivePreset,
              taskClass: effectiveTaskClass,
              attempts: outcome.attempts,
              streamed: stream,
              score: outcome.selected.breakdown,
              usage: outcome.response.usage,
              rescuedSpillover: outcome.ledgerEntry.rescuedSpillover,
              estimatedAvoidedPaygUsd: outcome.ledgerEntry.estimatedAvoidedPaygUsd,
              hiveContextRecordIds,
              content: outcome.response.content,
            },
            null,
            2,
          ),
        );
      } else {
        if (!outcome.streamedToStdout) {
          io.stdout(outcome.response.content);
        }
        io.stdout(
          `[headrace: ${outcome.account.id}/${outcome.selected.modelId} · preset=${effectivePreset} · class=${effectiveTaskClass} · score=${outcome.selected.breakdown.totalScore.toFixed(3)} · spillover=${outcome.selected.breakdown.spilloverUrgency.toFixed(2)} · attempts=${outcome.attempts}]`,
        );
      }
      return 0;
    } catch (err) {
      io.stderr(err instanceof Error ? err.message : String(err));
      return 1;
    } finally {
      try {
        await authBroker.saveToStore(store, pool, trajectoryTracker, Date.now());
      } catch {
        // Best-effort auth-state persistence.
      }
    }
  }

  if (cmd === "route") {
    const prompt = positionals.slice(1).join(" ").trim() || "Routing simulation";
    const taskClassRes = validateEnumFlag(
      flags.class,
      VALID_TASK_CLASSES,
      "class",
      "backend_implementation",
    );
    if (!taskClassRes.ok) {
      io.stderr(taskClassRes.error);
      return 1;
    }
    const presetRes = validateEnumFlag(flags.preset, VALID_PRESETS, "preset", "balanced");
    if (!presetRes.ok) {
      io.stderr(presetRes.error);
      return 1;
    }
    const weightRes = validateEnumFlag(flags.weight, VALID_WEIGHTS, "weight", "medium");
    if (!weightRes.ok) {
      io.stderr(weightRes.error);
      return 1;
    }
    const trustRes = validateEnumFlag(flags.trust, VALID_TRUST_TIERS, "trust", "private");
    if (!trustRes.ok) {
      io.stderr(trustRes.error);
      return 1;
    }

    let routeWorkspaceId: string | undefined;
    if (typeof flags.workspace === "string" || typeof flags.cwd === "string") {
      try {
        routeWorkspaceId = resolveCliWorkspace(flags);
      } catch (err) {
        io.stderr(err instanceof Error ? err.message : String(err));
        return 1;
      }
    }

    const { pool, authBroker, trajectoryTracker, customModels } = loadHydratedPoolContext(
      store,
      nowMs,
    );
    const decision = routeTask(
      pool,
      {
        promptSummary: prompt,
        taskClass: taskClassRes.value,
        preset: presetRes.value,
        weight: weightRes.value,
        trustTier: trustRes.value,
        requireZeroDataRetention: flags["zero-retention"] === true,
      },
      {
        nowMs,
        observations: store.loadObservations(),
        workspaceId: routeWorkspaceId,
        customModelCatalog: customModels.models,
        customBenchmarkPriors: customModels.benchmarkPriors,
        trajectories: trajectoryTracker.forecastPool(pool, nowMs),
        providerHealthMultipliers: authBroker.getProviderHealthMultipliers(nowMs),
      },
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

    let packId: WorkflowPackId | undefined;
    if (flags.pack !== undefined) {
      if (typeof flags.pack !== "string" || !Object.hasOwn(WORKFLOW_PACKS, flags.pack)) {
        io.stderr(
          `Unknown workflow pack '${String(flags.pack)}'. Run 'headrace workflows' to list packs.`,
        );
        return 1;
      }
      packId = flags.pack as WorkflowPackId;
    }

    let preset: RoutingPreset | undefined;
    if (flags.preset !== undefined) {
      const presetRes = validateEnumFlag(flags.preset, VALID_PRESETS, "preset", "balanced");
      if (!presetRes.ok) {
        io.stderr(presetRes.error);
        return 1;
      }
      preset = presetRes.value;
    }

    let trustTier: TrustTier | undefined;
    if (flags.trust !== undefined) {
      const trustRes = validateEnumFlag(flags.trust, VALID_TRUST_TIERS, "trust", "private");
      if (!trustRes.ok) {
        io.stderr(trustRes.error);
        return 1;
      }
      trustTier = trustRes.value;
    }

    let composeWorkspaceId: string | undefined;
    if (typeof flags.workspace === "string" || typeof flags.cwd === "string") {
      try {
        composeWorkspaceId = resolveCliWorkspace(flags);
      } catch (err) {
        io.stderr(err instanceof Error ? err.message : String(err));
        return 1;
      }
    }

    const { pool, authBroker, trajectoryTracker, customModels } = loadHydratedPoolContext(
      store,
      nowMs,
    );
    const plan = composeGoal(goal, pool, {
      nowMs,
      packId,
      preset,
      trustTier,
      requireZeroDataRetention: flags["zero-retention"] === true,
      headraceHome: homeOverride,
      observations: store.loadObservations(),
      workspaceId: composeWorkspaceId,
      customModelCatalog: customModels.models,
      customBenchmarkPriors: customModels.benchmarkPriors,
      trajectories: trajectoryTracker.forecastPool(pool, nowMs),
      providerHealthMultipliers: authBroker.getProviderHealthMultipliers(nowMs),
    });

    if (flags.run === true) {
      let maxParallelStages = 1;
      if (flags.parallel !== undefined) {
        const parRes = parseStrictIntFlag(flags.parallel, "parallel", 1, 16);
        if (!parRes.ok) {
          io.stderr(parRes.error);
          return 1;
        }
        maxParallelStages = parRes.value;
      }
      let runWorkspaceId: string;
      try {
        runWorkspaceId = resolveCliWorkspace(flags);
      } catch (err) {
        io.stderr(err instanceof Error ? err.message : String(err));
        return 1;
      }
      const runCwd =
        typeof flags.cwd === "string"
          ? flags.cwd
          : typeof flags.workspace === "string"
            ? undefined
            : process.cwd();
      const adapters = new AdapterRegistry(undefined, { headraceHome: homeOverride });
      let report: Awaited<ReturnType<typeof startPersistedDagRun>>;
      try {
        report = await withSigintAbort((signal) =>
          startPersistedDagRun(store, plan, {
            accounts: pool,
            adapters,
            authBroker,
            trajectoryTracker,
            maxParallelStages,
            workspaceId: runWorkspaceId,
            cwd: runCwd,
            signal,
          }),
        );
      } finally {
        try {
          await authBroker.saveToStore(store, pool, trajectoryTracker, Date.now());
        } catch {
          // Best-effort auth-state persistence after DAG run.
        }
      }
      if (asJson) {
        io.stdout(JSON.stringify(report, null, 2));
        return report.status === "failed" ? 1 : 0;
      }
      io.stdout(`DAG RUN ${report.runId} — status: ${report.status.toUpperCase()}`);
      for (const o of report.outcomes) {
        const meta = o.accountId ? ` via ${o.accountId}/${o.modelId}` : "";
        io.stdout(`  • ${o.nodeId}: ${o.status}${meta}`);
        if (o.approvalDigest) {
          io.stdout(
            `    Approve & resume: headrace runs approve ${report.runId} --digest ${o.approvalDigest}`,
          );
        }
        if (o.error) {
          io.stdout(`    Error: ${o.error}`);
        }
      }
      if (report.status === "failed") {
        io.stdout(`  Resume later with: headrace runs resume ${report.runId}`);
      }
      return report.status === "failed" ? 1 : 0;
    }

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

  if (cmd === "auth") {
    const sub = positionals[1] ?? "status";
    const pool = loadOrCreatePool(store, nowMs);

    if (sub === "login") {
      const targetId = positionals[2] ?? (typeof flags.id === "string" ? flags.id : "");
      if (!targetId) {
        io.stderr("Usage: headrace auth login <accountId> [--dry-run]");
        return 1;
      }
      const account = pool.find((a) => a.id === targetId);
      if (!account) {
        io.stderr(`Account '${targetId}' not found in pool.`);
        return 1;
      }
      try {
        const plan = buildVaultLoginPlan(account, { headraceHome: homeOverride });
        if (flags["dry-run"] === true) {
          if (asJson) {
            io.stdout(
              JSON.stringify(
                {
                  dryRun: true,
                  accountId: plan.accountId,
                  adapterKind: plan.adapterKind,
                  binary: plan.binary,
                  args: plan.args,
                  vaultHome: plan.vaultHome,
                  notes: plan.notes,
                },
                null,
                2,
              ),
            );
          } else {
            io.stdout(`Isolated Vault Login Plan for '${plan.accountId}' (${plan.adapterKind})`);
            io.stdout(`  Vault Home: ${plan.vaultHome}`);
            io.stdout(`  Command:    ${[plan.binary, ...plan.args].join(" ")}`);
            io.stdout(`  Notes:      ${plan.notes}`);
          }
          return 0;
        }
        io.stdout(`Launching ${plan.binary} in isolated 0700 vault ${plan.vaultHome}...`);
        const loginRes = await runInteractiveVaultLogin(plan);
        if (loginRes.exitCode !== 0) {
          io.stderr(`Login exited with code ${String(loginRes.exitCode)}.`);
          return 1;
        }
        const loginDoneMs = Date.now();
        // Signing in again does not re-enable an account its owner switched off.
        if (account.health !== "disabled") account.health = "healthy";
        account.cooldownUntil = undefined;
        account.lastRefreshedAt = new Date(loginDoneMs).toISOString();
        account.lastHealthMessage = "Re-authenticated via interactive vault login.";
        const authBroker = new AuthBroker({ lockDir: store.locksDir });
        await authBroker.resetAccountsInStore(store, [account.id], loginDoneMs);
        const adapters = new AdapterRegistry(undefined, { headraceHome: homeOverride });
        const probe = await adapters.probeQuota(account);
        const persistLoginToPool = async (
          probedQuota?: AccountRecord["quota"],
          probedAtIso?: string,
        ): Promise<void> => {
          store.initDirs();
          await withVaultLock(
            store.locksDir,
            "pool-state",
            async () => {
              const loadedPool = store.loadPool();
              const diskPool = loadedPool.length > 0 ? loadedPool : pool;
              const target = diskPool.find((a) => a.id === account.id);
              if (target) {
                if (target.health !== "disabled") target.health = "healthy";
                target.cooldownUntil = undefined;
                target.lastRefreshedAt = account.lastRefreshedAt;
                target.lastHealthMessage = account.lastHealthMessage;
                if (probedQuota) {
                  target.quota = mergeQuotaSnapshot(target.quota, probedQuota);
                }
                if (probedAtIso) {
                  const prevMs = target.lastProbedAt ? Date.parse(target.lastProbedAt) : Number.NaN;
                  const nextMs = Date.parse(probedAtIso);
                  if (!Number.isFinite(prevMs) || (Number.isFinite(nextMs) && nextMs >= prevMs)) {
                    target.lastProbedAt = probedAtIso;
                  }
                }
              }
              if (target || loadedPool.length === 0) {
                store.savePool(diskPool);
              }
            },
            { timeoutMs: 5_000 },
          );
        };
        if (probe.ok) {
          const probeDoneMs = Math.max(Date.now(), loginDoneMs + 1);
          const rawCapturedMs = Date.parse(probe.quota.capturedAt);
          const probeIso = new Date(probeDoneMs).toISOString();
          const effectiveQuota =
            !Number.isFinite(rawCapturedMs) || rawCapturedMs <= loginDoneMs
              ? {
                  ...probe.quota,
                  capturedAt: probeIso,
                  windows: probe.quota.windows.map((w) => ({ ...w, capturedAt: probeIso })),
                }
              : probe.quota;
          account.quota = mergeQuotaSnapshot(account.quota, effectiveQuota);
          account.lastProbedAt = probeIso;
          const tracker = new QuotaTrajectoryTracker();
          tracker.recordSnapshot(account.id, effectiveQuota, probeDoneMs);
          authBroker.markAccountMutated(account.id, probeDoneMs);
          await persistLoginToPool(effectiveQuota, probeIso);
          await authBroker.saveToStore(store, [account], tracker, probeDoneMs);
          io.stdout(
            `Authenticated '${account.id}' and refreshed quota (${probe.quota.windows.length} windows).`,
          );
        } else {
          await persistLoginToPool();
          io.stdout(`Login completed for '${account.id}'. (${probe.error})`);
        }
        return 0;
      } catch (err) {
        io.stderr(err instanceof Error ? err.message : String(err));
        return 1;
      }
    }

    if (sub === "status") {
      const filterId = positionals[2];
      const targets = filterId ? pool.filter((a) => a.id === filterId) : pool;
      if (filterId && targets.length === 0) {
        io.stderr(`Account '${filterId}' not found in pool.`);
        return 1;
      }
      const adapters = new AdapterRegistry(undefined, { headraceHome: homeOverride });
      const results: Array<{ accountId: string; adapter: string; ok: boolean; detail: string }> =
        [];
      for (const acc of targets) {
        let adapterName: string = acc.adapterKind ?? "openai_compat";
        try {
          adapterName = adapters.resolve(acc).name;
        } catch {
          // Keep default name
        }
        const probe = await adapters.probeQuota(acc);
        results.push({
          accountId: acc.id,
          adapter: adapterName,
          ok: probe.ok,
          detail: probe.ok ? `${probe.quota.windows.length} quota windows` : probe.error,
        });
      }
      if (asJson) {
        io.stdout(JSON.stringify(results, null, 2));
        return 0;
      }
      for (const r of results) {
        io.stdout(`${r.ok ? "✓" : "·"} ${r.accountId.padEnd(20)} (${r.adapter}) — ${r.detail}`);
      }
      return 0;
    }

    if (sub === "reset") {
      const targetId = positionals[2] ?? "";
      if (!targetId || positionals.length > 3 || afterDoubleDash.length > 0) {
        io.stderr("Usage: headrace auth reset <accountId> [--home <dir>] [--json]");
        return 1;
      }
      let disabled = false;
      let found = false;
      store.initDirs();
      await withVaultLock(
        store.locksDir,
        "pool-state",
        async () => {
          const saved = store.loadPool();
          const target = saved.find((a) => a.id === targetId);
          if (!target) return;
          found = true;
          disabled = target.health === "disabled";
          if (disabled) return;
          target.health = "healthy";
          target.cooldownUntil = undefined;
          target.lastHealthMessage = undefined;
          store.savePool(saved);
        },
        { timeoutMs: 5_000 },
      );
      if (!found) {
        io.stderr(`Account '${targetId}' not found in pool.`);
        return 1;
      }
      if (disabled) {
        io.stderr(`Account '${targetId}' is disabled in pool.json, so it was left as it is.`);
        return 1;
      }
      await new AuthBroker({ lockDir: store.locksDir }).resetAccountsInStore(
        store,
        [targetId],
        Date.now(),
      );
      if (asJson) {
        io.stdout(JSON.stringify({ reset: targetId }, null, 2));
      } else {
        io.stdout(
          `Account '${targetId}' is back in rotation. A running gateway picks this up, but restart it if you changed an environment variable.`,
        );
      }
      return 0;
    }

    if (sub === "health") {
      const { pool: hydratedPool, authBroker } = loadHydratedPoolContext(store, nowMs);
      const diagnostics = authBroker.getDiagnostics(hydratedPool, nowMs);
      const providerMultipliers = authBroker.getProviderHealthMultipliers(nowMs);
      if (asJson) {
        io.stdout(JSON.stringify({ diagnostics, providerMultipliers }, null, 2));
        return 0;
      }
      io.stdout(`HEADRACE AUTH & CIRCUIT-BREAKER HEALTH (${diagnostics.length} accounts)`);
      io.stdout("─".repeat(96));
      for (const d of diagnostics) {
        const refreshNote = d.needsProactiveRefresh ? " [REFRESH-DUE]" : "";
        const halfOpenNote = d.circuitHalfOpen ? " [HALF-OPEN]" : "";
        const cdNote =
          d.cooldownRemainingMs > 0 ? ` cooldown=${formatDuration(d.cooldownRemainingMs)}` : "";
        io.stdout(
          `  • ${d.accountId.padEnd(20)} state=${d.effectiveHealth.padEnd(16)} rel=${d.reliabilityScore.toFixed(2)} fails=${d.consecutiveFailures}${cdNote}${halfOpenNote}${refreshNote}`,
        );
      }
      return 0;
    }

    if (sub === "init-token") {
      try {
        const info = await ensureGatewayTokenFile(homeOverride);
        if (asJson) {
          io.stdout(JSON.stringify({ tokenPath: info.tokenPath, created: info.created }, null, 2));
        } else {
          io.stdout(
            `${info.created ? "Created" : "Verified"} 0600 gateway auth token at ${info.tokenPath}`,
          );
          io.stdout(
            `Start authenticated gateway with: headrace serve --require-auth${homeOverride ? ` --home ${homeOverride}` : ""}`,
          );
        }
        return 0;
      } catch (err) {
        io.stderr(err instanceof Error ? err.message : String(err));
        return 1;
      }
    }

    if (sub === "set-secret") {
      const secretName = positionals[2] ?? "";
      if (!secretName) {
        io.stderr("Usage: printf '%s' \"$API_KEY\" | headrace auth set-secret <name>");
        return 1;
      }
      if (positionals.length > 3 || afterDoubleDash.length > 0) {
        io.stderr(
          "Refusing raw secret value in command-line arguments (visible in process list). Pipe the secret via stdin.",
        );
        return 1;
      }
      try {
        assertSafeSecretName(secretName);
      } catch (err) {
        io.stderr(err instanceof Error ? err.message : String(err));
        return 1;
      }
      if (!io.stdin && process.stdin.isTTY) {
        io.stderr(
          "Refusing to read a secret from an interactive TTY (would echo plaintext). Pipe via stdin, e.g.: printf '%s' \"$API_KEY\" | headrace auth set-secret <name>",
        );
        return 1;
      }
      try {
        const readStdinBounded = async (): Promise<string> => {
          if (io.stdin) {
            const supplied = await io.stdin();
            if (Buffer.byteLength(supplied, "utf8") > MAX_SECRET_PLAINTEXT_BYTES + 2) {
              throw new Error(
                `Vault secret input exceeds ${MAX_SECRET_PLAINTEXT_BYTES}-byte limit.`,
              );
            }
            return supplied;
          }
          const chunks: Buffer[] = [];
          let total = 0;
          for await (const chunk of process.stdin) {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
            total += buf.byteLength;
            if (total > MAX_SECRET_PLAINTEXT_BYTES + 2) {
              throw new Error(
                `Vault secret input exceeds ${MAX_SECRET_PLAINTEXT_BYTES}-byte limit.`,
              );
            }
            chunks.push(buf);
          }
          return Buffer.concat(chunks).toString("utf8");
        };
        const rawSecret = (await readStdinBounded()).replace(/\r?\n$/, "");
        if (!rawSecret.trim()) {
          io.stderr("No secret received on stdin.");
          return 1;
        }
        const meta = await saveVaultSecret(secretName, rawSecret, { headraceHome: homeOverride });
        if (asJson) {
          io.stdout(JSON.stringify(meta, null, 2));
        } else {
          io.stdout(`Encrypted vault secret '${meta.name}' stored (keyId=${meta.keyId}).`);
        }
        return 0;
      } catch (err) {
        io.stderr(err instanceof Error ? err.message : String(err));
        return 1;
      }
    }

    if (sub === "list-secrets") {
      try {
        const secrets = listVaultSecrets(homeOverride);
        if (asJson) {
          io.stdout(JSON.stringify({ secrets }, null, 2));
          return 0;
        }
        io.stdout(`ENCRYPTED VAULT SECRETS (${secrets.length})`);
        for (const s of secrets) {
          io.stdout(`  • ${s.name.padEnd(28)} keyId=${s.keyId} updated=${s.updatedAt}`);
        }
        return 0;
      } catch (err) {
        io.stderr(err instanceof Error ? err.message : String(err));
        return 1;
      }
    }

    if (sub === "delete-secret") {
      const secretName = positionals[2] ?? "";
      if (!secretName) {
        io.stderr("Usage: headrace auth delete-secret <name>");
        return 1;
      }
      try {
        const deleted = await deleteVaultSecret(secretName, { headraceHome: homeOverride });
        if (asJson) {
          io.stdout(JSON.stringify({ name: secretName, deleted }, null, 2));
        } else {
          io.stdout(
            deleted
              ? `Deleted encrypted vault secret '${secretName}'.`
              : `Vault secret '${secretName}' not found.`,
          );
        }
        return 0;
      } catch (err) {
        io.stderr(err instanceof Error ? err.message : String(err));
        return 1;
      }
    }

    io.stderr(
      `Unknown auth subcommand '${sub}'. Use login, reset, status, health, init-token, set-secret, list-secrets, or delete-secret.`,
    );
    return 1;
  }

  if (cmd === "runs") {
    const sub = positionals[1] ?? "list";
    if (sub === "list") {
      const runs = store.listDagRuns(50);
      if (asJson) {
        io.stdout(JSON.stringify(runs, null, 2));
        return 0;
      }
      if (runs.length === 0) {
        io.stdout(
          "No persisted DAG runs found. Execute one with 'headrace compose \"<goal>\" --run'.",
        );
        return 0;
      }
      for (const r of runs) {
        const doneCount = r.outcomes.filter((o) => o.status === "completed").length;
        io.stdout(
          `• ${r.runId} [${r.status}] (${doneCount}/${r.plan.nodes.length} stages) — ${r.plan.goal}`,
        );
      }
      return 0;
    }

    if (sub === "show") {
      const runId = positionals[2] ?? "";
      if (!runId) {
        io.stderr("Usage: headrace runs show <runId>");
        return 1;
      }
      try {
        const run = store.loadDagRun(runId);
        if (!run) {
          io.stderr(`DAG run '${runId}' not found.`);
          return 1;
        }
        if (asJson) {
          io.stdout(JSON.stringify(run, null, 2));
          return 0;
        }
        io.stdout(`DAG RUN ${run.runId} [${run.status}]`);
        io.stdout(`Goal: ${run.plan.goal}`);
        for (const o of run.outcomes) {
          io.stdout(
            `  • ${o.nodeId}: ${o.status}${o.accountId ? ` (${o.accountId}/${o.modelId})` : ""}`,
          );
          if (o.approvalDigest) io.stdout(`    Pending digest: ${o.approvalDigest}`);
          if (o.error) io.stdout(`    Error: ${o.error}`);
        }
        return 0;
      } catch (err) {
        io.stderr(err instanceof Error ? err.message : String(err));
        return 1;
      }
    }

    if (sub === "approve") {
      const runId = positionals[2] ?? "";
      const digest = typeof flags.digest === "string" ? flags.digest.trim() : "";
      if (!runId || !digest) {
        io.stderr("Usage: headrace runs approve <runId> --digest <sha256> [--parallel <1..16>]");
        return 1;
      }
      let maxParallelStages = 1;
      if (flags.parallel !== undefined) {
        const parRes = parseStrictIntFlag(flags.parallel, "parallel", 1, 16);
        if (!parRes.ok) {
          io.stderr(parRes.error);
          return 1;
        }
        maxParallelStages = parRes.value;
      }
      const { pool, authBroker, trajectoryTracker } = loadHydratedPoolContext(store, nowMs);
      const adapters = new AdapterRegistry(undefined, { headraceHome: homeOverride });
      try {
        const report = await withSigintAbort((signal) =>
          approveAndResumeDagRun(store, runId, digest, {
            accounts: pool,
            adapters,
            authBroker,
            trajectoryTracker,
            maxParallelStages,
            signal,
          }),
        );
        if (asJson) {
          io.stdout(JSON.stringify(report, null, 2));
        } else {
          io.stdout(`Resumed DAG RUN ${report.runId} — status: ${report.status.toUpperCase()}`);
          if (report.status === "failed") {
            io.stdout(`  Resume later with: headrace runs resume ${report.runId}`);
          }
          for (const o of report.outcomes) {
            io.stdout(
              `  • ${o.nodeId}: ${o.status}${o.accountId ? ` (${o.accountId}/${o.modelId})` : ""}`,
            );
          }
        }
        return report.status === "failed" ? 1 : 0;
      } catch (err) {
        io.stderr(err instanceof Error ? err.message : String(err));
        return 1;
      } finally {
        try {
          await authBroker.saveToStore(store, pool, trajectoryTracker, Date.now());
        } catch {
          // Best-effort auth-state persistence.
        }
      }
    }

    if (sub === "resume") {
      const runId = positionals[2] ?? "";
      if (!runId) {
        io.stderr("Usage: headrace runs resume <runId> [--force] [--parallel <1..16>]");
        return 1;
      }
      let maxParallelStages = 1;
      if (flags.parallel !== undefined) {
        const parRes = parseStrictIntFlag(flags.parallel, "parallel", 1, 16);
        if (!parRes.ok) {
          io.stderr(parRes.error);
          return 1;
        }
        maxParallelStages = parRes.value;
      }
      const { pool, authBroker, trajectoryTracker } = loadHydratedPoolContext(store, nowMs);
      const adapters = new AdapterRegistry(undefined, { headraceHome: homeOverride });
      try {
        const report = await withSigintAbort((signal) =>
          resumeDagRun(store, runId, {
            accounts: pool,
            adapters,
            authBroker,
            trajectoryTracker,
            maxParallelStages,
            signal,
            force: flags.force === true,
          }),
        );
        if (asJson) {
          io.stdout(JSON.stringify(report, null, 2));
        } else {
          io.stdout(`Resumed DAG RUN ${report.runId} — status: ${report.status.toUpperCase()}`);
          if (report.status === "failed") {
            io.stdout(`  Resume later with: headrace runs resume ${report.runId}`);
          }
          for (const o of report.outcomes) {
            io.stdout(
              `  • ${o.nodeId}: ${o.status}${o.accountId ? ` (${o.accountId}/${o.modelId})` : ""}`,
            );
            if (o.approvalDigest) {
              io.stdout(
                `    Approve & resume: headrace runs approve ${report.runId} --digest ${o.approvalDigest}`,
              );
            }
          }
        }
        return report.status === "failed" ? 1 : 0;
      } catch (err) {
        io.stderr(err instanceof Error ? err.message : String(err));
        return 1;
      } finally {
        try {
          await authBroker.saveToStore(store, pool, trajectoryTracker, Date.now());
        } catch {
          // Best-effort auth-state persistence.
        }
      }
    }

    io.stderr(`Unknown runs subcommand '${sub}'. Use list, show, approve, or resume.`);
    return 1;
  }

  if (cmd === "hive") {
    const sub = positionals[1] ?? "blackboard";
    const hiveStore = new HiveMemoryStore(store);

    const trustRes = validateEnumFlag(flags.trust, VALID_TRUST_TIERS, "trust", "private");
    if (!trustRes.ok) {
      io.stderr(trustRes.error);
      return 1;
    }

    let limit: number | undefined;
    if (flags.limit !== undefined) {
      const limitRes = parseStrictIntFlag(flags.limit, "limit", 1, 100);
      if (!limitRes.ok) {
        io.stderr(limitRes.error);
        return 1;
      }
      limit = limitRes.value;
    }

    const parseCsvKinds = ():
      | { ok: true; kinds?: HiveRecordKind[] }
      | { ok: false; error: string } => {
      if (typeof flags.kind !== "string") return { ok: true };
      const items = flags.kind
        .split(",")
        .map((k) => k.trim())
        .filter(Boolean);
      for (const k of items) {
        if (!HIVE_RECORD_KINDS.has(k as HiveRecordKind)) {
          return {
            ok: false,
            error: `Invalid Hive record kind '${k}'. Allowed: ${[...HIVE_RECORD_KINDS].join(", ")}.`,
          };
        }
      }
      return { ok: true, kinds: items as HiveRecordKind[] };
    };

    const parseCsvList = (raw: string | boolean | undefined): string[] | undefined => {
      if (typeof raw !== "string") return undefined;
      return raw
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    };

    if (sub === "blackboard" || sub === "status") {
      const kindsRes = parseCsvKinds();
      if (!kindsRes.ok) {
        io.stderr(kindsRes.error);
        return 1;
      }
      const requireZdrFilter = flags["zero-retention"] === true;
      const allowZdr = requireZdrFilter || trustRes.value === "regulated";
      try {
        const workspaceId = resolveCliWorkspace(flags);
        const hits = hiveStore.query({
          workspaceId,
          scope: "blackboard",
          kinds: kindsRes.kinds,
          focusFiles: parseCsvList(flags.files),
          maxTrustTier: trustRes.value,
          allowZeroDataRetention: allowZdr,
          includeQuarantined: flags["include-quarantined"] === true,
          filter: requireZdrFilter
            ? (r) => r.requireZeroDataRetention === true || r.trustTier === "regulated"
            : undefined,
          limit: limit ?? 30,
          nowMs,
        });
        const summary = hiveStore.summarize(workspaceId, {
          nowMs,
          maxTrustTier: trustRes.value,
          allowZeroDataRetention: allowZdr,
        });

        if (asJson) {
          io.stdout(
            JSON.stringify(
              {
                workspaceId,
                summary,
                records: hits.map((h) => h.record),
                hits,
              },
              null,
              2,
            ),
          );
          return 0;
        }

        io.stdout(
          `HEADRACE HIVE BLACKBOARD — workspace '${workspaceId}' (${summary.activeBlackboardCount} active blackboard, ${summary.activeMemoryCount} consolidated memory, ${summary.quarantinedCount} quarantined)`,
        );
        io.stdout("─".repeat(96));
        if (hits.length === 0) {
          io.stdout("  No active blackboard entries matching filters.");
          return 0;
        }
        for (const hit of hits) {
          const r = hit.record;
          const staleTag = r.staleness === "potentially_stale" ? " [STALE]" : "";
          const filesTag =
            r.relatedFiles.length > 0 ? ` · files: ${r.relatedFiles.join(", ")}` : "";
          io.stdout(
            `• ${r.id} [${r.kind} · ${r.verificationStatus} · ${r.trustTier}${staleTag}] ${r.title}`,
          );
          io.stdout(`    ${r.summary}${filesTag}`);
        }
        return 0;
      } catch (err) {
        io.stderr(err instanceof Error ? err.message : String(err));
        return 1;
      }
    }

    if (sub === "query") {
      const queryText = positionals.slice(2).join(" ").trim();
      const scopeRes = validateEnumFlag(
        flags.scope,
        new Set<HiveScope | "all">(["all", "blackboard", "memory"]),
        "scope",
        "all",
      );
      if (!scopeRes.ok) {
        io.stderr(scopeRes.error);
        return 1;
      }
      const kindsRes = parseCsvKinds();
      if (!kindsRes.ok) {
        io.stderr(kindsRes.error);
        return 1;
      }
      const requireZdrFilter = flags["zero-retention"] === true;
      const allowZdr = requireZdrFilter || trustRes.value === "regulated";

      try {
        const workspaceId = resolveCliWorkspace(flags);
        const hits = hiveStore.query({
          workspaceId,
          query: queryText || undefined,
          scope: scopeRes.value,
          kinds: kindsRes.kinds,
          focusFiles: parseCsvList(flags.files),
          maxTrustTier: trustRes.value,
          allowZeroDataRetention: allowZdr,
          includeQuarantined: flags["include-quarantined"] === true,
          filter: requireZdrFilter
            ? (r) => r.requireZeroDataRetention === true || r.trustTier === "regulated"
            : undefined,
          limit: limit ?? 15,
          nowMs,
        });
        const summary = hiveStore.summarize(workspaceId, {
          nowMs,
          maxTrustTier: trustRes.value,
          allowZeroDataRetention: allowZdr,
        });

        if (asJson) {
          io.stdout(JSON.stringify({ workspaceId, query: queryText, summary, hits }, null, 2));
          return 0;
        }

        io.stdout(
          `HIVE QUERY (${workspaceId}) — ${hits.length} hit(s) for ${queryText ? `'${queryText}'` : "(all active)"}`,
        );
        for (const hit of hits) {
          const r = hit.record;
          io.stdout(
            `  ${hit.score.toFixed(3)}  [${r.scope}:${r.kind} · ${r.verificationStatus}] ${r.title} (${r.id})`,
          );
          io.stdout(`         ${r.summary}`);
        }
        return 0;
      } catch (err) {
        io.stderr(err instanceof Error ? err.message : String(err));
        return 1;
      }
    }

    if (sub === "post") {
      let workspaceId: string;
      try {
        workspaceId = resolveCliWorkspace(flags);
      } catch (err) {
        io.stderr(err instanceof Error ? err.message : String(err));
        return 1;
      }
      const rawKind = typeof flags.kind === "string" ? flags.kind.trim() : "fact";
      if (!HIVE_RECORD_KINDS.has(rawKind as HiveRecordKind)) {
        io.stderr(
          `Invalid '--kind' value '${rawKind}'. Allowed: ${[...HIVE_RECORD_KINDS].join(", ")}.`,
        );
        return 1;
      }
      const kind = rawKind as HiveRecordKind;
      const title = typeof flags.title === "string" ? flags.title.trim() : "";
      const summary =
        typeof flags.summary === "string"
          ? flags.summary.trim()
          : positionals.slice(2).join(" ").trim();
      if (!title || !summary) {
        io.stderr(
          'Usage: headrace hive post --kind <kind> --title "<title>" --summary "<summary>" [--files f1:line,f2]',
        );
        return 1;
      }
      const defaultScope: HiveScope = HIVE_MEMORY_KINDS.has(kind as HiveMemoryKind)
        ? "memory"
        : "blackboard";
      const scopeRes = validateEnumFlag(
        flags.scope,
        new Set<HiveScope>(["blackboard", "memory"]),
        "scope",
        defaultScope,
      );
      if (!scopeRes.ok) {
        io.stderr(scopeRes.error);
        return 1;
      }
      const originRes = validateEnumFlag(
        flags.origin,
        new Set<HiveSourceOrigin>(["agent", "dag", "human", "sandbox", "consolidation", "radar"]),
        "origin",
        "human",
      );
      if (!originRes.ok) {
        io.stderr(originRes.error);
        return 1;
      }

      try {
        const posted = await hiveStore.post(
          {
            workspaceId,
            scope: scopeRes.value,
            kind,
            title,
            summary,
            details: typeof flags.details === "string" ? flags.details : undefined,
            relatedFiles: parseCsvList(flags.files),
            tags: parseCsvList(flags.tags),
            linkedRecordIds: parseCsvList(flags.links)?.map((linkId) => assertSafeRecordId(linkId)),
            trustTier: trustRes.value,
            requireZeroDataRetention: flags["zero-retention"] === true,
            verificationStatus: flags.verified === true ? "verified" : "unverified",
            supersedesId:
              typeof flags.supersedes === "string"
                ? assertSafeRecordId(flags.supersedes)
                : undefined,
            provenance: {
              origin: originRes.value,
              commitSha: typeof flags.commit === "string" ? flags.commit : undefined,
              evidencePackId:
                typeof flags.evidence === "string" ? assertSafeRecordId(flags.evidence) : undefined,
            },
          },
          nowMs,
        );
        if (asJson) {
          io.stdout(JSON.stringify(posted, null, 2));
        } else {
          io.stdout(
            `${posted.deduplicated ? "Confirmed existing" : "Posted"} Hive record ${posted.record.id} (${posted.record.scope}:${posted.record.kind}, status=${posted.record.verificationStatus}) in '${workspaceId}'.`,
          );
        }
        return 0;
      } catch (err) {
        io.stderr(err instanceof Error ? err.message : String(err));
        return 1;
      }
    }

    if (sub === "promote") {
      const recordId = positionals[2] ?? (typeof flags.id === "string" ? flags.id : "");
      if (!recordId) {
        io.stderr(
          "Usage: headrace hive promote <recordId> [--workspace <id>] [--to-memory] [--memory-kind <kind>] [--evidence <packId>]",
        );
        return 1;
      }
      let targetKind: HiveMemoryKind | undefined;
      if (typeof flags["memory-kind"] === "string") {
        if (!HIVE_MEMORY_KINDS.has(flags["memory-kind"] as HiveMemoryKind)) {
          io.stderr(
            `Invalid '--memory-kind' '${flags["memory-kind"]}'. Allowed: ${[...HIVE_MEMORY_KINDS].join(", ")}.`,
          );
          return 1;
        }
        targetKind = flags["memory-kind"] as HiveMemoryKind;
      }
      try {
        const workspaceId = resolveCliWorkspace(flags);
        const promoted = await hiveStore.promote({
          workspaceId,
          recordId,
          targetScope: flags["to-memory"] === true ? "memory" : undefined,
          targetKind,
          evidencePackId: typeof flags.evidence === "string" ? flags.evidence : undefined,
          maxTrustTier: trustRes.value,
          nowMs,
        });
        if (asJson) {
          io.stdout(JSON.stringify({ record: promoted }, null, 2));
        } else {
          io.stdout(
            `Promoted Hive record ${promoted.id} -> ${promoted.scope}:${promoted.kind} (${promoted.verificationStatus}).`,
          );
        }
        return 0;
      } catch (err) {
        io.stderr(err instanceof Error ? err.message : String(err));
        return 1;
      }
    }

    if (sub === "reject") {
      const recordId = positionals[2] ?? (typeof flags.id === "string" ? flags.id : "");
      if (!recordId) {
        io.stderr("Usage: headrace hive reject <recordId> [--workspace <id>] [--reason <text>]");
        return 1;
      }
      try {
        const workspaceId = resolveCliWorkspace(flags);
        const rejected = await hiveStore.reject({
          workspaceId,
          recordId,
          reason: typeof flags.reason === "string" ? flags.reason : undefined,
          maxTrustTier: trustRes.value,
          nowMs,
        });
        if (asJson) {
          io.stdout(JSON.stringify({ record: rejected }, null, 2));
        } else {
          io.stdout(`Rejected Hive record ${rejected.id} (status=${rejected.status}).`);
        }
        return 0;
      } catch (err) {
        io.stderr(err instanceof Error ? err.message : String(err));
        return 1;
      }
    }

    if (sub === "handoff") {
      let tokenBudget: number | undefined;
      if (flags.budget !== undefined) {
        const budgetRes = parseStrictIntFlag(flags.budget, "budget", 400, 6000);
        if (!budgetRes.ok) {
          io.stderr(budgetRes.error);
          return 1;
        }
        tokenBudget = budgetRes.value;
      }
      const sessionId = typeof flags.session === "string" ? flags.session.trim() : undefined;
      const goalOverride =
        typeof flags.goal === "string"
          ? flags.goal.trim()
          : positionals.slice(2).join(" ").trim() || undefined;
      const explicitWorkspace =
        typeof flags.workspace === "string" ? flags.workspace.trim() : undefined;
      const cwd =
        typeof flags.cwd === "string"
          ? flags.cwd
          : sessionId || explicitWorkspace
            ? undefined
            : process.cwd();
      const { pool, authBroker, trajectoryTracker, customModels } = loadHydratedPoolContext(
        store,
        nowMs,
      );

      try {
        const workspaceId = explicitWorkspace
          ? assertSafeWorkspaceId(explicitWorkspace)
          : undefined;
        const capsule = await buildHandoffCapsule({
          workspaceId,
          cwd,
          sessionId,
          goalOverride,
          pool,
          hiveStore,
          maxTrustTier: trustRes.value,
          requireZeroDataRetention: flags["zero-retention"] === true,
          tokenBudget,
          routerOptions: {
            observations: store.loadObservations(),
            workspaceId,
            customModelCatalog: customModels.models,
            customBenchmarkPriors: customModels.benchmarkPriors,
            trajectories: trajectoryTracker.forecastPool(pool, nowMs),
            providerHealthMultipliers: authBroker.getProviderHealthMultipliers(nowMs),
          },
          recordOnBlackboard: flags.record === true,
          requireSession: Boolean(sessionId && !goalOverride),
          nowMs,
        });
        if (asJson) {
          io.stdout(JSON.stringify(capsule, null, 2));
        } else {
          io.stdout(capsule.resumePrompt);
        }
        return 0;
      } catch (err) {
        io.stderr(err instanceof Error ? err.message : String(err));
        return 1;
      }
    }

    if (sub === "consolidate") {
      const modeRes = validateEnumFlag(
        flags.mode,
        new Set<"auto" | "local" | "spillover">(["auto", "local", "spillover"]),
        "mode",
        "auto",
      );
      if (!modeRes.ok) {
        io.stderr(modeRes.error);
        return 1;
      }
      try {
        const workspaceId = resolveCliWorkspace(flags);
        const repoDir =
          typeof flags.cwd === "string"
            ? flags.cwd
            : typeof flags.workspace === "string"
              ? undefined
              : process.cwd();
        const { pool, authBroker, trajectoryTracker } = loadHydratedPoolContext(store, nowMs);
        const pacer = new RequestPacer();
        const adapters = new AdapterRegistry(undefined, { headraceHome: homeOverride });
        const touchedAccountUpdates = new Map<
          string,
          { account: AccountRecord; updatedQuota?: AccountRecord["quota"] }
        >();

        let report: Awaited<ReturnType<typeof consolidateHiveMemory>>;
        try {
          report = await consolidateHiveMemory({
            workspaceId,
            hiveStore,
            store,
            repoDir,
            mode: modeRes.value,
            dryRun: flags["dry-run"] === true,
            allowPayg: flags["allow-payg"] === true,
            maxTrustTier: trustRes.value,
            requireZeroDataRetention: flags["zero-retention"] === true,
            accounts: pool,
            authBroker,
            nowMs,
            completer: async (accountId, modelId, messages, signal) => {
              const account = pool.find((a) => a.id === accountId);
              if (!account) return { ok: false, error: `Account '${accountId}' not found.` };
              if (account.activeTasks >= account.maxConcurrency) {
                return { ok: false, error: `Account '${accountId}' is at concurrency capacity.` };
              }
              account.activeTasks += 1;
              try {
                await pacer.waitForSlot(account, signal);
                if (isAccountUnavailable(account, pool, Date.now())) {
                  return { ok: false, error: `Account '${accountId}' became unavailable.` };
                }
                const res = await adapters.complete(account, { model: modelId, messages }, signal);
                const doneMs = Date.now();
                if (res.ok) {
                  if (res.response.updatedQuota) {
                    account.quota = mergeQuotaSnapshot(account.quota, res.response.updatedQuota);
                    trajectoryTracker.recordSnapshot(account.id, res.response.updatedQuota, doneMs);
                  }
                  authBroker.recordSuccess(account, doneMs);
                  const prevQuota = touchedAccountUpdates.get(account.id)?.updatedQuota;
                  const mergedUpdatedQuota =
                    prevQuota && res.response.updatedQuota
                      ? mergeQuotaSnapshot(prevQuota, res.response.updatedQuota)
                      : (res.response.updatedQuota ?? prevQuota);
                  touchedAccountUpdates.set(account.id, {
                    account,
                    ...(mergedUpdatedQuota ? { updatedQuota: mergedUpdatedQuota } : {}),
                  });
                  return {
                    ok: true,
                    content: res.response.content,
                    promptTokens: res.response.usage.promptTokens,
                    completionTokens: res.response.usage.completionTokens,
                  };
                }
                authBroker.recordError(account, { ...res.error, modelId }, doneMs);
                const prevQuota = touchedAccountUpdates.get(account.id)?.updatedQuota;
                touchedAccountUpdates.set(account.id, {
                  account,
                  ...(prevQuota ? { updatedQuota: prevQuota } : {}),
                });
                return { ok: false, error: res.error.message };
              } catch (e) {
                return { ok: false, error: e instanceof Error ? e.message : String(e) };
              } finally {
                account.activeTasks = Math.max(0, account.activeTasks - 1);
              }
            },
          });
        } finally {
          if (touchedAccountUpdates.size > 0) {
            try {
              await authBroker.saveToStore(store, pool, trajectoryTracker, Date.now());
            } catch {
              // Best-effort auth-state persistence.
            }
          }

          // Selectively merge ONLY newly observed quota updates onto a freshly loaded pool.json
          // under lock — runtime health, reliability, cooldowns, and unsupportedModels live
          // exclusively in auth-state.json (saved above with resetAtMs & recency protection) so
          // transient lockouts never bake into pool.json or clobber concurrent `auth login`/`disabled`.
          const quotaUpdates = [...touchedAccountUpdates.entries()].filter(([, u]) =>
            Boolean(u.updatedQuota),
          );
          if (quotaUpdates.length > 0 && fs.existsSync(store.poolPath)) {
            try {
              store.initDirs();
              await withVaultLock(
                store.locksDir,
                "pool-state",
                async () => {
                  if (!fs.existsSync(store.poolPath)) return;
                  const diskPool = store.loadPool();
                  if (diskPool.length === 0) return;
                  let changed = false;
                  for (const [accId, update] of quotaUpdates) {
                    const target = diskPool.find((a) => a.id === accId);
                    if (!target || !update.updatedQuota) continue;
                    const merged = mergeQuotaSnapshot(target.quota, update.updatedQuota);
                    if (merged !== target.quota) {
                      target.quota = merged;
                      changed = true;
                    }
                  }
                  if (changed) {
                    store.savePool(diskPool);
                  }
                },
                { timeoutMs: 5_000 },
              );
            } catch {
              // Best-effort pool state save.
            }
          }
        }

        if (asJson) {
          io.stdout(JSON.stringify(report, null, 2));
          return 0;
        }
        io.stdout(
          `HIVE CONSOLIDATION (${report.workspaceId}, mode=${report.mode}${report.dryRun ? ", DRY-RUN" : ""})`,
        );
        io.stdout(
          `  Phase 1 (Local):     expired=${report.expiredPruned}, stale=${report.staleMarked}, dagFailures=${report.dagOutcomesIngested}, autoPromoted=${report.autoPromotedCount}`,
        );
        if (report.llmConsolidationRan) {
          io.stdout(
            `  Phase 2 (Spillover): drained ${report.rescuedTokens} tokens via ${report.spilloverAccountId}/${report.spilloverModelId} -> created=${report.llmMemoriesCreated}, deduplicated=${report.llmMemoriesDeduplicated}`,
          );
        } else if (report.llmSkippedReason) {
          io.stdout(`  Phase 2 (Spillover): skipped (${report.llmSkippedReason})`);
        }
        return 0;
      } catch (err) {
        io.stderr(err instanceof Error ? err.message : String(err));
        return 1;
      }
    }

    if (sub === "claim") {
      const coordStore = new HiveCoordinationStore(store);
      const agentId = typeof flags.agent === "string" ? flags.agent.trim() : "";
      const intent = typeof flags.intent === "string" ? flags.intent.trim() : "";
      const rawPaths =
        typeof flags.paths === "string"
          ? flags.paths
          : typeof flags.files === "string"
            ? flags.files
            : "";
      const scopePaths = rawPaths
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      if (!agentId || !intent || scopePaths.length === 0) {
        io.stderr(
          'Usage: headrace hive claim --agent <id> --paths <p1,p2> --intent "<msg>" [--mode exclusive_write|shared_read] [--ttl-sec <n>]',
        );
        return 1;
      }
      const modeRes = validateEnumFlag(
        flags.mode,
        HIVE_LEASE_MODES,
        "mode",
        "exclusive_write" as HiveLeaseMode,
      );
      if (!modeRes.ok) {
        io.stderr(modeRes.error);
        return 1;
      }
      const originRes = validateEnumFlag(
        flags.origin,
        new Set<HiveSourceOrigin>(["agent", "dag", "human", "sandbox", "consolidation", "radar"]),
        "origin",
        "agent",
      );
      if (!originRes.ok) {
        io.stderr(originRes.error);
        return 1;
      }
      let ttlMs: number | undefined;
      if (flags["ttl-sec"] !== undefined) {
        const ttlRes = parseStrictIntFlag(flags["ttl-sec"], "ttl-sec", 30, 7200);
        if (!ttlRes.ok) {
          io.stderr(ttlRes.error);
          return 1;
        }
        ttlMs = ttlRes.value * 1000;
      }
      try {
        const workspaceId = resolveCliWorkspace(flags);
        const result = await coordStore.claimLease(
          {
            workspaceId,
            origin: originRes.value,
            trustTier: trustRes.value,
            requireZeroDataRetention: flags["zero-retention"] === true,
            agentId,
            role: typeof flags.role === "string" ? flags.role : undefined,
            mode: modeRes.value,
            scopePaths,
            intent,
            ttlMs,
            allowConflict: flags["allow-conflict"] === true,
          },
          nowMs,
        );
        if (asJson) {
          io.stdout(JSON.stringify(result, null, 2));
        } else if (result.granted && result.lease) {
          io.stdout(
            `${result.renewed ? "Renewed" : "Granted"} lease ${result.lease.leaseId} (${result.lease.mode}) on ${result.lease.scopePaths.join(", ")} until ${result.lease.expiresAt}`,
          );
        } else {
          io.stderr(
            `Lease conflict (${result.conflicts.length}): ${result.conflicts.map((c) => `${c.ownerAgentId} holds ${c.overlappingPaths.join(",")} (${c.intent})`).join("; ")}`,
          );
        }
        return result.granted ? 0 : 1;
      } catch (err) {
        io.stderr(err instanceof Error ? err.message : String(err));
        return 1;
      }
    }

    if (sub === "release") {
      const coordStore = new HiveCoordinationStore(store);
      const leaseId = positionals[2] ?? (typeof flags.lease === "string" ? flags.lease.trim() : "");
      const agentId = typeof flags.agent === "string" ? flags.agent.trim() : undefined;
      if (!leaseId || (!agentId && flags.force !== true)) {
        io.stderr(
          "Usage: headrace hive release <leaseId> --agent <id> (or pass --force for operator override)",
        );
        return 1;
      }
      try {
        const workspaceId = resolveCliWorkspace(flags);
        const res = await coordStore.releaseLease({
          workspaceId,
          leaseId: assertSafeRecordId(leaseId),
          agentId,
          force: flags.force === true,
          nowMs,
        });
        if (asJson) {
          io.stdout(JSON.stringify({ released: res.released, leaseId: res.leaseId }, null, 2));
        } else {
          io.stdout(
            res.released
              ? `Released lease ${res.leaseId} in '${workspaceId}'.`
              : `Lease '${res.leaseId}' was already expired or released.`,
          );
        }
        return 0;
      } catch (err) {
        io.stderr(err instanceof Error ? err.message : String(err));
        return 1;
      }
    }

    if (sub === "leases") {
      const coordStore = new HiveCoordinationStore(store);
      const allowZdr = flags["zero-retention"] === true || trustRes.value === "regulated";
      try {
        const workspaceId = resolveCliWorkspace(flags);
        const leases = coordStore.listActiveLeases(workspaceId, {
          nowMs,
          maxTrustTier: trustRes.value,
          allowZeroDataRetention: allowZdr,
          includeQuarantined: flags["include-quarantined"] === true,
        });
        if (asJson) {
          io.stdout(JSON.stringify({ workspaceId, leases }, null, 2));
          return 0;
        }
        io.stdout(`ACTIVE SCOPE LEASES (${workspaceId}): ${leases.length}`);
        for (const l of leases) {
          io.stdout(
            `  • ${l.leaseId} [${l.mode}] ${l.agentId} -> ${l.scopePaths.join(", ")} (${l.intent}) expires=${l.expiresAt}`,
          );
        }
        return 0;
      } catch (err) {
        io.stderr(err instanceof Error ? err.message : String(err));
        return 1;
      }
    }

    if (sub === "signal") {
      const coordStore = new HiveCoordinationStore(store);
      if (typeof flags.kind !== "string" || !flags.kind.trim()) {
        io.stderr(`Flag '--kind' is required. Allowed: ${[...HIVE_SIGNAL_KINDS].join(", ")}.`);
        return 1;
      }
      const kindRes = validateEnumFlag(
        flags.kind,
        HIVE_SIGNAL_KINDS,
        "kind",
        "blocker" as HiveSignalKind,
      );
      if (!kindRes.ok) {
        io.stderr(kindRes.error);
        return 1;
      }
      const fromAgentId = typeof flags.agent === "string" ? flags.agent.trim() : "";
      const summary = typeof flags.summary === "string" ? flags.summary.trim() : "";
      if (!fromAgentId || !summary) {
        io.stderr(
          'Usage: headrace hive signal --kind <kind> --agent <from> --summary "<msg>" [--to <agent>] [--files <f1,f2>]',
        );
        return 1;
      }
      const trustRes = validateEnumFlag(flags.trust, VALID_TRUST_TIERS, "trust", "private");
      if (!trustRes.ok) {
        io.stderr(trustRes.error);
        return 1;
      }
      const scopeFiles =
        typeof flags.files === "string"
          ? flags.files
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean)
          : undefined;
      try {
        const workspaceId = resolveCliWorkspace(flags);
        const res = await coordStore.emitSignal(
          {
            workspaceId,
            kind: kindRes.value,
            origin: "agent",
            fromAgentId,
            fromRole: typeof flags.role === "string" ? flags.role : undefined,
            toAgentId: typeof flags.to === "string" ? flags.to : undefined,
            toRole: typeof flags["to-role"] === "string" ? flags["to-role"] : undefined,
            scopeFiles,
            summary,
            refRecordId:
              typeof flags["ref-record"] === "string"
                ? assertSafeRecordId(flags["ref-record"])
                : undefined,
            idempotencyKey:
              typeof flags["idempotency-key"] === "string" ? flags["idempotency-key"] : undefined,
            trustTier: trustRes.value,
            requireZeroDataRetention: flags["zero-retention"] === true,
          },
          nowMs,
        );
        if (asJson) {
          io.stdout(JSON.stringify(res, null, 2));
        } else {
          io.stdout(
            `${res.deduplicated ? "Deduplicated" : "Emitted"} signal #${res.signal.seq} (${res.signal.kind}) in '${workspaceId}': ${res.signal.summary}`,
          );
        }
        return 0;
      } catch (err) {
        io.stderr(err instanceof Error ? err.message : String(err));
        return 1;
      }
    }

    if (sub === "poll") {
      const coordStore = new HiveCoordinationStore(store);
      const trustRes = validateEnumFlag(flags.trust, VALID_TRUST_TIERS, "trust", "private");
      if (!trustRes.ok) {
        io.stderr(trustRes.error);
        return 1;
      }
      let sinceSeq = 0;
      if (flags.since !== undefined) {
        const sinceRes = parseStrictIntFlag(flags.since, "since", 0, 1_000_000_000);
        if (!sinceRes.ok) {
          io.stderr(sinceRes.error);
          return 1;
        }
        sinceSeq = sinceRes.value;
      }
      const focusFiles =
        typeof flags.files === "string"
          ? flags.files
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean)
          : undefined;
      try {
        const workspaceId = resolveCliWorkspace(flags);
        const allowZdr = flags["zero-retention"] === true || trustRes.value === "regulated";
        const delta = coordStore.pollDelta({
          workspaceId,
          agentId: typeof flags.agent === "string" ? flags.agent : undefined,
          role: typeof flags.role === "string" ? flags.role : undefined,
          focusFiles,
          sinceSeq,
          maxTrustTier: trustRes.value,
          allowZeroDataRetention: allowZdr,
          includeQuarantined: flags["include-quarantined"] === true,
          limit: limit ?? 20,
          nowMs,
        });
        if (asJson) {
          io.stdout(JSON.stringify(delta, null, 2));
          return 0;
        }
        io.stdout(
          `HIVE DELTA (${workspaceId}) cursor=${delta.cursor} latestSeq=${delta.latestSeq} signals=${delta.signals.length} peerLeases=${delta.activePeerLeases.length}`,
        );
        for (const l of delta.activePeerLeases) {
          io.stdout(`  [lease:${l.mode}] ${l.agentId} -> ${l.scopePaths.join(", ")} (${l.intent})`);
        }
        for (const s of delta.signals) {
          io.stdout(`  [sig#${s.seq}:${s.kind}] ${s.fromAgentId}: ${s.summary}`);
        }
        return 0;
      } catch (err) {
        io.stderr(err instanceof Error ? err.message : String(err));
        return 1;
      }
    }

    io.stderr(
      `Unknown hive subcommand '${sub}'. Use blackboard, query, post, promote, reject, handoff, consolidate, claim, release, leases, signal, or poll.`,
    );
    return 1;
  }

  if (cmd === "savings") {
    if (flags.audit === true) {
      try {
        const pool = store.loadPool();
        const report = auditStoreLedger(store, {
          accounts: pool.length > 0 ? pool : undefined,
          nowMs,
        });
        if (asJson) {
          io.stdout(JSON.stringify(report, null, 2));
          return report.valid ? 0 : 1;
        }
        io.stdout(
          `HEADRACE LEDGER AUDIT: ${report.valid ? "PASS" : "FAIL"} (${report.checkedCount} entries, ${report.anomalyCount} anomalies)`,
        );
        for (const a of report.anomalies.slice(0, 20)) {
          io.stdout(`  [!] #${a.index} (${a.accountId}) ${a.kind}: ${a.detail}`);
        }
        if (report.truncatedAnomalies) {
          io.stdout(
            `  ... (${report.anomalyCount - report.anomalies.length} additional anomalies)`,
          );
        }
        return report.valid ? 0 : 1;
      } catch (err) {
        io.stderr(err instanceof Error ? err.message : String(err));
        return 1;
      }
    }
    if (flags.series !== undefined) {
      const rawBucket = typeof flags.series === "string" ? flags.series.trim().toLowerCase() : "";
      if (rawBucket !== "hour" && rawBucket !== "day" && rawBucket !== "week") {
        io.stderr("Flag '--series' must be one of: hour, day, week.");
        return 1;
      }
      try {
        const report = buildSpilloverTimeSeries(store.iterateLedgerEntries(), {
          bucket: rawBucket as SpilloverSeriesBucketKind,
          nowMs,
        });
        if (asJson) {
          io.stdout(JSON.stringify(report, null, 2));
          return 0;
        }
        io.stdout(
          `HEADRACE SPILLOVER TIME SERIES (bucket=${report.bucket}, ${report.totalBuckets} buckets)`,
        );
        for (const b of report.buckets) {
          io.stdout(
            `  • ${b.bucketStart.slice(0, 16)}  reqs=${String(b.requestCount).padStart(4)}  rescued=${String(b.rescuedRequestCount).padStart(4)}  tokens=${b.totalTokens.toLocaleString().padStart(9)}  rescued=$${b.estimatedRescuedSpilloverUsd.toFixed(4)}`,
          );
        }
        return 0;
      } catch (err) {
        io.stderr(err instanceof Error ? err.message : String(err));
        return 1;
      }
    }
    if (flags.export !== undefined) {
      const rawFormat = typeof flags.export === "string" ? flags.export.trim().toLowerCase() : "";
      if (rawFormat !== "csv" && rawFormat !== "ndjson") {
        io.stderr("Flag '--export' must be 'csv' or 'ndjson'.");
        return 1;
      }
      if (flags.out !== undefined) {
        if (typeof flags.out !== "string" || !flags.out.trim()) {
          io.stderr("Flag '--out' must be a non-empty file path.");
          return 1;
        }
        let tmpPath: string | undefined;
        try {
          const outPath = path.resolve(flags.out.trim());
          assertNotSymlink(outPath);
          const parent = path.dirname(outPath);
          assertNotSymlink(parent);
          tmpPath = path.join(
            parent,
            `.${path.basename(outPath)}.tmp.${process.pid}.${randomUUID()}`,
          );
          const fd = fs.openSync(
            tmpPath,
            fs.constants.O_WRONLY |
              fs.constants.O_CREAT |
              fs.constants.O_EXCL |
              (fs.constants.O_NOFOLLOW ?? 0),
            0o600,
          );
          let exportedCount = 0;
          try {
            if (rawFormat === "csv") {
              fs.writeSync(fd, `${SPILLOVER_LEDGER_CSV_HEADER}\r\n`, undefined, "utf8");
            }
            for (const entry of store.iterateLedgerEntries()) {
              if (rawFormat === "csv") {
                const row = formatSpilloverLedgerCsvRow(entry);
                if (row !== null) {
                  fs.writeSync(fd, `${row}\r\n`, undefined, "utf8");
                  exportedCount += 1;
                }
              } else {
                fs.writeSync(fd, `${JSON.stringify(entry)}\n`, undefined, "utf8");
                exportedCount += 1;
              }
            }
            fs.fsyncSync(fd);
          } finally {
            fs.closeSync(fd);
          }
          fs.renameSync(tmpPath, outPath);
          tmpPath = undefined;
          if (asJson) {
            io.stdout(
              JSON.stringify(
                { exported: outPath, format: rawFormat, entries: exportedCount },
                null,
                2,
              ),
            );
          } else {
            io.stdout(`Exported ${exportedCount} ledger entries (${rawFormat}) to ${outPath}`);
          }
          return 0;
        } catch (err) {
          if (tmpPath) {
            try {
              fs.unlinkSync(tmpPath);
            } catch {
              // Ignore temp cleanup failure.
            }
          }
          io.stderr(err instanceof Error ? err.message : String(err));
          return 1;
        }
      }
      try {
        if (rawFormat === "csv") {
          io.stdout(SPILLOVER_LEDGER_CSV_HEADER);
        }
        for (const entry of store.iterateLedgerEntries()) {
          if (rawFormat === "csv") {
            const row = formatSpilloverLedgerCsvRow(entry);
            if (row !== null) io.stdout(row);
          } else {
            io.stdout(JSON.stringify(entry));
          }
        }
        return 0;
      } catch (err) {
        io.stderr(err instanceof Error ? err.message : String(err));
        return 1;
      }
    }
    const summary = summarizeStoreLedger(store, nowMs);
    if (asJson) {
      io.stdout(JSON.stringify(summary, null, 2));
      return 0;
    }
    io.stdout(`HEADRACE SPILLOVER-RESCUE SAVINGS LEDGER (${summary.entryCount} routed requests)`);
    io.stdout("─".repeat(88));
    io.stdout(
      `  Rescued Expiring Requests:  ${summary.rescuedRequestCount} (${summary.rescuedTokens.toLocaleString()} tokens)`,
    );
    io.stdout(`  Total Pooled Tokens:        ${summary.totalTokens.toLocaleString()}`);
    io.stdout(`  Est. Rescued Spillover:     $${summary.estimatedRescuedSpilloverUsd.toFixed(4)}`);
    io.stdout(`  Est. Avoided PAYG Value:    $${summary.estimatedAvoidedPaygUsd.toFixed(4)}`);
    if (summary.byAccount.length > 0) {
      io.stdout("");
      for (const acc of summary.byAccount) {
        io.stdout(
          `  • ${acc.accountId.padEnd(20)} ${String(acc.requests).padStart(4)} reqs · ${acc.totalTokens.toLocaleString().padStart(9)} tok · rescued $${acc.estimatedRescuedSpilloverUsd.toFixed(4)}`,
        );
      }
    }
    return 0;
  }

  if (cmd === "verify") {
    const tier = typeof flags.tier === "string" ? flags.tier : "0";
    if (!["0", "1", "2", "3", "4", "5"].includes(tier)) {
      io.stderr("Flag '--tier' for verify must be 0, 1, 2, 3, 4, or 5.");
      return 1;
    }
    const checkCmd = afterDoubleDash.length > 0 ? afterDoubleDash : positionals.slice(1);
    const cwd = typeof flags.cwd === "string" ? flags.cwd : process.cwd();
    const commitSha = typeof flags.commit === "string" ? flags.commit : undefined;

    if ((tier === "0" || tier === "1" || tier === "2") && checkCmd.length === 0) {
      io.stderr(`Provide a command after '--': headrace verify --tier ${tier} -- npm test`);
      return 1;
    }

    let cpuLimitCores: number | undefined;
    if (flags.cpus !== undefined) {
      if (tier !== "1" && tier !== "2") {
        io.stderr("Flag '--cpus' is only supported for '--tier 1' and '--tier 2'.");
        return 1;
      }
      const rawCpus = typeof flags.cpus === "string" ? flags.cpus.trim() : "";
      const parsedCpus = /^\d+(?:\.\d+)?$/.test(rawCpus) ? Number(rawCpus) : Number.NaN;
      if (!Number.isFinite(parsedCpus) || parsedCpus < 0.01 || parsedCpus > 1024) {
        io.stderr(
          `Invalid '--cpus' value '${String(flags.cpus)}': expected a decimal number between 0.01 and 1024.`,
        );
        return 1;
      }
      cpuLimitCores = parsedCpus;
    }

    let memoryLimitMb: number | undefined;
    if (flags.memory !== undefined) {
      if (tier !== "1" && tier !== "2") {
        io.stderr("Flag '--memory' is only supported for '--tier 1' and '--tier 2'.");
        return 1;
      }
      const minMem = tier === "2" ? 256 : 64;
      const rawMem = typeof flags.memory === "string" ? flags.memory.trim() : "";
      const parsedMem = /^\d+(?:\.\d+)?$/.test(rawMem) ? Number(rawMem) : Number.NaN;
      if (!Number.isFinite(parsedMem) || parsedMem < minMem || parsedMem > 1_048_576) {
        io.stderr(
          `Invalid '--memory' value '${String(flags.memory)}': expected a decimal number between ${minMem} and 1048576 (MiB).`,
        );
        return 1;
      }
      memoryLimitMb = parsedMem;
    }

    try {
      let result: Awaited<ReturnType<typeof runWorktreeCheck>>;
      if (tier === "0") {
        result = await runWorktreeCheck({
          cwd,
          command: checkCmd,
          commitSha,
          headraceHome: homeOverride,
        });
      } else if (tier === "1") {
        result = await runContainerVerification({
          image: typeof flags.image === "string" ? flags.image : "node:22-alpine",
          checkoutDir: cwd,
          heldOutDir: typeof flags.heldout === "string" ? flags.heldout : undefined,
          command: checkCmd,
          cpuLimitCores,
          memoryLimitMb,
          commitSha,
          headraceHome: homeOverride,
        });
      } else if (tier === "2") {
        const rawRuntime = typeof flags.runtime === "string" ? flags.runtime : "gvisor";
        if (rawRuntime !== "gvisor" && rawRuntime !== "tart" && rawRuntime !== "firecracker") {
          io.stderr("Flag '--runtime' for Tier 2 must be 'gvisor', 'tart', or 'firecracker'.");
          return 1;
        }
        if (rawRuntime === "tart" && (cpuLimitCores !== undefined || memoryLimitMb !== undefined)) {
          io.stderr(
            "Flags '--cpus' and '--memory' are not supported for Tier 2 '--runtime tart'; configure VM resources with 'tart set <vm> --cpu <n> --memory <mb>'.",
          );
          return 1;
        }
        result = await runMicroVmVerification({
          runtime: rawRuntime as MicroVmRuntime,
          imageOrVm: typeof flags.image === "string" ? flags.image : "node:22-alpine",
          checkoutDir: cwd,
          heldOutDir: typeof flags.heldout === "string" ? flags.heldout : undefined,
          command: checkCmd,
          cpuLimitCores,
          memoryLimitMb,
          commitSha,
          headraceHome: homeOverride,
        });
      } else if (tier === "3") {
        const baseUrl = typeof flags["base-url"] === "string" ? flags["base-url"] : "";
        if (!baseUrl) {
          io.stderr("Tier 3 browser QA requires '--base-url <http(s)://...>'.");
          return 1;
        }
        const project =
          typeof flags.project === "string"
            ? (flags.project as "chromium" | "firefox" | "webkit")
            : undefined;
        result = await runPlaywrightQa({
          baseUrl,
          cwd,
          testFile: typeof flags["test-file"] === "string" ? flags["test-file"] : undefined,
          persona: typeof flags.persona === "string" ? flags.persona : undefined,
          project,
          commitSha,
          headraceHome: homeOverride,
        });
      } else if (tier === "4") {
        const platform = typeof flags.platform === "string" ? flags.platform : "ios";
        if (platform !== "ios" && platform !== "android") {
          io.stderr("Tier 4 mobile QA requires '--platform ios|android'.");
          return 1;
        }
        const deviceId = typeof flags.device === "string" ? flags.device : "";
        const flowPath = typeof flags.flow === "string" ? flags.flow : "";
        if (!deviceId || !flowPath) {
          io.stderr("Tier 4 mobile QA requires '--device <udid-or-serial>' and '--flow <path>'.");
          return 1;
        }
        result = await runMobileQa({
          platform,
          deviceId,
          flowPath,
          commitSha,
          headraceHome: homeOverride,
        });
      } else {
        const inputVideoPath = typeof flags.video === "string" ? flags.video : "";
        if (!inputVideoPath) {
          io.stderr("Tier 5 creative sensory QA requires '--video <local-file-path>'.");
          return 1;
        }
        const fps = typeof flags.fps === "string" ? Number(flags.fps) : undefined;
        result = await runCreativeSensoryCheck({
          inputVideoPath,
          fps,
          commitSha,
          headraceHome: homeOverride,
        });
      }

      const verified = verifyEvidencePack(result.packDir, {
        requireSigned: true,
        headraceHome: homeOverride ?? store.homeDir,
      });
      if (asJson) {
        io.stdout(
          JSON.stringify(
            {
              verdict: result.verdict,
              exitCode: result.exitCode,
              durationMs: result.durationMs,
              packDir: result.packDir,
              evidenceValid: verified.valid,
              signed: verified.signed,
              trustedSigner: verified.trustedSigner,
              keyId: verified.keyId,
              manifest: result.manifest,
            },
            null,
            2,
          ),
        );
      } else {
        io.stdout(
          `Verification ${result.verdict.toUpperCase()} (tier=${tier}, exit=${String(result.exitCode)}, ${result.durationMs}ms)`,
        );
        io.stdout(
          `  QA Evidence Pack: ${result.packDir} (SHA-256 verified=${String(verified.valid)}, signed=${String(verified.signed)}, trusted=${String(verified.trustedSigner)})`,
        );
      }
      return result.verdict === "passed" && verified.valid ? 0 : 1;
    } catch (err) {
      io.stderr(err instanceof Error ? err.message : String(err));
      return 1;
    }
  }

  if (cmd === "evidence") {
    const sub = positionals[1] ?? "";
    if (sub === "keygen") {
      try {
        const key = ensureEvidenceAttestationKey(homeOverride);
        if (asJson) {
          io.stdout(
            JSON.stringify(
              {
                keyId: key.keyId,
                publicKeyPath: key.publicKeyPath,
                publicKeyPem: key.publicKeyPem,
              },
              null,
              2,
            ),
          );
        } else {
          io.stdout(`Ed25519 QA Evidence Attestation Key ready (keyId=${key.keyId})`);
          if (key.publicKeyPath) {
            io.stdout(`  Public key: ${key.publicKeyPath}`);
          }
        }
        return 0;
      } catch (err) {
        io.stderr(err instanceof Error ? err.message : String(err));
        return 1;
      }
    }

    if (sub === "verify") {
      const packDir = positionals[2] ?? "";
      if (!packDir) {
        io.stderr(
          "Usage: headrace evidence verify <packDir> [--require-signed] [--pubkey <pemPath>] [--home <dir>] [--json]",
        );
        return 1;
      }
      try {
        let trustedPublicKeysPem: string[] | undefined;
        if (flags.pubkey !== undefined) {
          if (typeof flags.pubkey !== "string" || !flags.pubkey.trim()) {
            io.stderr(
              "Flag '--pubkey' must be a non-empty path to an Ed25519 SPKI public key PEM.",
            );
            return 1;
          }
          const pemPath = flags.pubkey.trim();
          assertNotSymlink(pemPath);
          const fd = fs.openSync(
            pemPath,
            fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0),
          );
          try {
            const st = fs.fstatSync(fd);
            if (!st.isFile() || st.size === 0 || st.size > 8192) {
              throw new Error(`Invalid public key PEM file '${pemPath}'.`);
            }
            const pemText = readBoundedUtf8FromFd(fd, 8192, pemPath);
            if (!pemText.trim()) {
              throw new Error(`Invalid public key PEM file '${pemPath}'.`);
            }
            trustedPublicKeysPem = [pemText];
          } finally {
            fs.closeSync(fd);
          }
        }
        const res = verifyEvidencePack(packDir, {
          requireSigned: flags["require-signed"] === true,
          trustedPublicKeysPem,
          headraceHome: trustedPublicKeysPem ? undefined : (homeOverride ?? store.homeDir),
        });
        if (asJson) {
          io.stdout(JSON.stringify(res, null, 2));
        } else {
          io.stdout(
            `EVIDENCE VERIFY: ${res.valid ? "PASS" : "FAIL"} (signed=${String(res.signed)}, trusted=${String(res.trustedSigner)}${res.keyId ? `, keyId=${res.keyId}` : ""})`,
          );
          for (const e of res.errors) {
            io.stdout(`  [!] ${e}`);
          }
        }
        return res.valid ? 0 : 1;
      } catch (err) {
        io.stderr(err instanceof Error ? err.message : String(err));
        return 1;
      }
    }

    io.stderr("Usage: headrace evidence <keygen|verify> [args]");
    return 1;
  }

  if (cmd === "radar") {
    const { pool, authBroker, trajectoryTracker, customModels } = loadHydratedPoolContext(
      store,
      nowMs,
    );
    const report = scanStalledSessions(pool, {
      nowMs,
      routerOptions: {
        observations: store.loadObservations(),
        customModelCatalog: customModels.models,
        customBenchmarkPriors: customModels.benchmarkPriors,
        trajectories: trajectoryTracker.forecastPool(pool, nowMs),
        providerHealthMultipliers: authBroker.getProviderHealthMultipliers(nowMs),
      },
    });

    if (asJson) {
      io.stdout(JSON.stringify(report, null, 2));
      return 0;
    }

    io.stdout(
      `HEADRACE SESSION RADAR (scanned ${report.scannedFiles} recent sessions; ${report.stalledSessions.length} stalled)`,
    );
    if (report.stalledSessions.length === 0) {
      io.stdout("  No stalled Claude Code or Codex sessions detected.");
      return 0;
    }
    for (const s of report.stalledSessions) {
      io.stdout(`• [${s.tool}] ${s.sessionId} — ${s.stopReason} (${s.lastActivityAt})`);
      if (s.cwd) io.stdout(`    Workspace: ${s.cwd}`);
      io.stdout(`    Detail:    ${s.detail}`);
      if (s.recommendedAccountId) {
        io.stdout(`    Handoff:   ${s.recommendedAccountId} / ${s.recommendedModelId}`);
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

  if (cmd === "eval") {
    const sub = positionals[1];
    if (sub !== "blind") {
      io.stderr(
        "Usage: headrace eval blind --fixtures <json> [--verdicts <json>] [--seed <seed>] [--json]",
      );
      return 1;
    }
    const fixturesPath = typeof flags.fixtures === "string" ? flags.fixtures : undefined;
    if (!fixturesPath) {
      io.stderr("Flag '--fixtures <path>' is required for 'headrace eval blind'.");
      return 1;
    }
    const readBoundedJson = (filePath: string): unknown => {
      const maxBytes = 4 * 1024 * 1024;
      const fd = fs.openSync(
        filePath,
        fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0),
      );
      try {
        const st = fs.fstatSync(fd);
        if (!st.isFile()) {
          throw new Error(`'${filePath}' is not a regular file.`);
        }
        if (st.size > maxBytes) {
          throw new Error(`'${filePath}' exceeds 4 MiB limit.`);
        }
        const chunks: Buffer[] = [];
        let total = 0;
        const buf = Buffer.alloc(64 * 1024);
        while (true) {
          const n = fs.readSync(fd, buf, 0, buf.length, null);
          if (n <= 0) break;
          total += n;
          if (total > maxBytes) {
            throw new Error(`'${filePath}' exceeds 4 MiB limit.`);
          }
          chunks.push(Buffer.from(buf.subarray(0, n)));
        }
        return JSON.parse(Buffer.concat(chunks, total).toString("utf8"));
      } finally {
        fs.closeSync(fd);
      }
    };
    try {
      const rawFixtures = readBoundedJson(fixturesPath);
      const cases = (
        Array.isArray(rawFixtures)
          ? rawFixtures
          : rawFixtures &&
              typeof rawFixtures === "object" &&
              Array.isArray((rawFixtures as { cases?: unknown }).cases)
            ? (rawFixtures as { cases: unknown[] }).cases
            : null
      ) as BlindEvalCase[] | null;
      if (!cases) {
        io.stderr(
          "Fixtures JSON must be an array of BlindEvalCase or an object with a 'cases' array.",
        );
        return 1;
      }
      const taskPrompt =
        typeof flags.task === "string"
          ? flags.task
          : rawFixtures &&
              typeof rawFixtures === "object" &&
              typeof (rawFixtures as { taskPrompt?: unknown }).taskPrompt === "string"
            ? (rawFixtures as { taskPrompt: string }).taskPrompt
            : "Review each blind item strictly against productFacts and report defect vs clean_control.";
      const seed = typeof flags.seed === "string" ? flags.seed : "headrace-blind-v1";
      const parseUnitFlag = (
        raw: string | boolean | undefined,
        name: string,
      ): number | undefined => {
        if (raw === undefined) return undefined;
        const trimmed = typeof raw === "string" ? raw.trim() : "";
        const n = /^(?:0(?:\.\d+)?|1(?:\.0+)?)$/.test(trimmed) ? Number(trimmed) : Number.NaN;
        if (!Number.isFinite(n) || n < 0 || n > 1) {
          throw new Error(`Flag '--${name}' must be a number in [0, 1].`);
        }
        return n;
      };
      const minRecall = parseUnitFlag(flags["min-recall"], "min-recall");
      const maxFalsePositiveRate = parseUnitFlag(flags["max-fp"], "max-fp");

      const packet = buildBlindEvalPacket(cases, { seed, taskPrompt, nowMs });

      const verdictsPath = typeof flags.verdicts === "string" ? flags.verdicts : undefined;
      if (verdictsPath) {
        const rawVerdicts = readBoundedJson(verdictsPath);
        const verdicts = (
          Array.isArray(rawVerdicts)
            ? rawVerdicts
            : rawVerdicts &&
                typeof rawVerdicts === "object" &&
                Array.isArray((rawVerdicts as { verdicts?: unknown }).verdicts)
              ? (rawVerdicts as { verdicts: unknown[] }).verdicts
              : null
        ) as BlindEvalVerdict[] | null;
        if (!verdicts) {
          io.stderr(
            "Verdicts JSON must be an array of BlindEvalVerdict or an object with a 'verdicts' array.",
          );
          return 1;
        }
        const scorecard = gradeBlindEval(
          packet,
          verdicts,
          {
            ...(minRecall !== undefined ? { minRecall } : {}),
            ...(maxFalsePositiveRate !== undefined ? { maxFalsePositiveRate } : {}),
          },
          nowMs,
        );
        if (asJson) {
          io.stdout(JSON.stringify(scorecard, null, 2));
        } else {
          io.stdout(
            `HEADRACE BLIND EVAL: ${scorecard.passedGate ? "PASS" : "FAIL"} (recall=${scorecard.recall}, fpRate=${scorecard.falsePositiveRate}, f1=${scorecard.f1}, graded=${scorecard.gradedCases}/${scorecard.totalCases})`,
          );
          for (const f of scorecard.gateFailures) {
            io.stdout(`  [!] ${f}`);
          }
        }
        return scorecard.passedGate ? 0 : 1;
      }

      if (asJson) {
        io.stdout(JSON.stringify(packet, null, 2));
      } else {
        io.stdout(
          `Built blind-eval packet (seed=${packet.seed}, items=${packet.blindItems.length}). Pass --json to capture blindItems and answerKey, then grade with --verdicts <file>.`,
        );
      }
      return 0;
    } catch (err) {
      io.stderr(err instanceof Error ? err.message : String(err));
      return 1;
    }
  }

  const v09Helpers = {
    validProviders: VALID_PROVIDERS,
    validPresets: VALID_PRESETS,
    validTrustTiers: VALID_TRUST_TIERS,
    parseStrictIntFlag,
    validateEnumFlag,
    readGatewayTokenFile,
    withSigintAbort,
    loadHydratedPoolContext,
    resolveCliWorkspace,
  };

  if (cmd === "arena") {
    return runArenaCommand({
      positionals: positionals.slice(1),
      flags,
      store,
      homeOverride,
      io,
      helpers: v09Helpers,
      deps,
    });
  }

  if (cmd === "alerts") {
    return runAlertsCommand(flags, positionals.slice(1), store, io, deps, v09Helpers);
  }

  if (cmd === "handoff") {
    return runHandoffCommand({
      positionals: positionals.slice(1),
      flags,
      store,
      homeOverride,
      io,
      helpers: v09Helpers,
      deps,
    });
  }

  if (cmd === "history") {
    return runHistoryCommand({
      flags,
      store,
      io,
      helpers: v09Helpers,
      deps,
    });
  }

  if (cmd === "costs") {
    return runCostsCommand({
      positionals: positionals.slice(1),
      flags,
      store,
      io,
      helpers: v09Helpers,
      deps,
    });
  }

  if (cmd === "calibrate") {
    return runCalibrateCommand({
      positionals: positionals.slice(1),
      flags,
      store,
      homeOverride,
      io,
      helpers: v09Helpers,
      deps,
    });
  }

  if (cmd === "recipe") {
    return runRecipeCommand({
      positionals: positionals.slice(1),
      flags,
      store,
      homeOverride,
      io,
      helpers: v09Helpers,
      deps,
    });
  }

  if (cmd === "guardrails") {
    return runGuardrailsCommand({
      positionals: positionals.slice(1),
      flags,
      store,
      homeOverride,
      io,
      helpers: v09Helpers,
      deps,
    });
  }

  if (cmd === "replay") {
    return runReplayCommand({
      positionals: positionals.slice(1),
      flags,
      store,
      homeOverride,
      io,
      helpers: v09Helpers,
      deps,
    });
  }

  if (cmd === "setup") {
    return runSetupCommand({
      positionals: positionals.slice(1),
      flags,
      store,
      homeOverride,
      io,
      helpers: v09Helpers,
      deps,
    });
  }

  if (cmd === "env") {
    return runEnvCommand({
      flags,
      positionals: positionals.slice(1),
      homeOverride,
      io,
      deps: {
        env: deps?.wrapEnv ?? deps?.watchEnv,
        readTokenFile: readGatewayTokenFile,
      },
    });
  }

  if (cmd === "discover" || cmd === "sync-local") {
    return runDiscoverCommand({
      commandName: cmd,
      flags,
      store,
      io,
      helpers: v09Helpers,
      deps,
    });
  }

  if (cmd === "usage") {
    return runUsageCommand({
      flags,
      store,
      io,
      helpers: v09Helpers,
      deps,
    });
  }

  if (cmd === "swarm") {
    return runSwarmCommand({
      positionals,
      flags,
      store,
      homeOverride,
      io,
      helpers: v09Helpers,
      deps,
    });
  }

  if (cmd === "infra") {
    return runInfraCommand({
      flags,
      io,
      deps,
    });
  }

  if (cmd === "daemon") {
    return runDaemonCommand({
      positionals,
      flags,
      homeOverride,
      io,
      helpers: v09Helpers,
      deps,
    });
  }

  if (cmd === "mcp") {
    return runMcpCommand({
      flags,
      homeOverride,
      stderr: io.stderr,
      signal: io.signal,
      deps: {
        input: deps?.mcpInput,
        output: deps?.mcpOutput,
        errorOutput: deps?.mcpError,
        fetch: deps?.fetch,
        nowMs: deps?.nowMs,
        collectLocalTelemetry: deps?.collectLocalTelemetry,
        collectHostInfraHealth: deps?.collectHostInfraHealth,
        radarScanRoots: deps?.radarScanRoots,
        antigravityBrainRoots: deps?.antigravityBrainRoots,
        env: deps?.mcpEnv,
      },
    });
  }

  if (cmd === "watch" || cmd === "top") {
    return runWatchCommand({
      flags,
      store,
      homeOverride,
      io,
      helpers: v09Helpers,
      deps,
    });
  }

  if (cmd === "open") {
    return runOpenCommand({
      flags,
      homeOverride,
      io,
      deps,
    });
  }

  if (cmd === "doctor") {
    const plistDir = typeof flags["plist-dir"] === "string" ? flags["plist-dir"] : undefined;
    const ollamaUrl = typeof flags["ollama-url"] === "string" ? flags["ollama-url"] : undefined;
    const extras = await collectDoctorExtras({
      homeOverride,
      plistDir,
      ollamaUrl,
      deps,
    });
    const caps = extras.caps;
    const headroom = probeHostHeadroom(store.homeDir, nowMs);
    if (asJson) {
      io.stdout(
        JSON.stringify(
          {
            ...caps,
            headroom,
            ollama: extras.ollama,
            globalBinary: extras.globalBinary,
            launchAgent: extras.launchAgent,
          },
          null,
          2,
        ),
      );
      return 0;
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
    return 0;
  }

  if (cmd === "serve") {
    let port = 7842;
    if (flags.port !== undefined) {
      const portRes = parseStrictIntFlag(flags.port, "port", 0, 65535);
      if (!portRes.ok) {
        io.stderr(portRes.error);
        return 1;
      }
      port = portRes.value;
    }
    const host = typeof flags.host === "string" ? flags.host : "127.0.0.1";
    let authToken = typeof flags["auth-token"] === "string" ? flags["auth-token"] : undefined;
    let managedTokenPath: string | undefined;
    if (flags["require-auth"] === true) {
      if (authToken !== undefined || typeof flags["auth-token-file"] === "string") {
        io.stderr("Use only one of '--require-auth', '--auth-token-file', or '--auth-token'.");
        return 1;
      }
      try {
        const info = await ensureGatewayTokenFile(homeOverride);
        authToken = info.token;
        managedTokenPath = info.tokenPath;
      } catch (err) {
        io.stderr(err instanceof Error ? err.message : String(err));
        return 1;
      }
    } else if (typeof flags["auth-token-file"] === "string") {
      if (authToken !== undefined) {
        io.stderr("Use either '--auth-token' or '--auth-token-file', not both.");
        return 1;
      }
      try {
        authToken = readGatewayTokenFile(flags["auth-token-file"]);
      } catch (err) {
        io.stderr(err instanceof Error ? err.message : String(err));
        return 1;
      }
    } else if (authToken !== undefined) {
      io.stderr(
        "Warning: '--auth-token' is visible to other local users in the process list; prefer HEADRACE_GATEWAY_TOKEN or '--auth-token-file'.",
      );
    }

    let adminToken: string | undefined;
    if (typeof flags["admin-token-file"] === "string") {
      try {
        adminToken = readGatewayTokenFile(flags["admin-token-file"]);
      } catch (err) {
        io.stderr(err instanceof Error ? err.message : String(err));
        return 1;
      }
    }

    let probeIntervalSec = 300;
    if (flags["probe-interval"] !== undefined) {
      const probeRes = parseStrictIntFlag(flags["probe-interval"], "probe-interval", 0, 86_400);
      if (!probeRes.ok) {
        io.stderr(probeRes.error);
        return 1;
      }
      probeIntervalSec = probeRes.value;
    }

    let autoSyncIntervalMs: number | undefined;
    if (flags["autosync-interval"] !== undefined) {
      const autoSyncRes = parseStrictIntFlag(
        flags["autosync-interval"],
        "autosync-interval",
        0,
        86_400,
      );
      if (!autoSyncRes.ok) {
        io.stderr(autoSyncRes.error);
        return 1;
      }
      autoSyncIntervalMs = autoSyncRes.value * 1000;
    }

    try {
      const gatewayOpts: Parameters<typeof startGateway>[0] & {
        autoSyncIntervalMs?: number;
      } = {
        host,
        port,
        authToken,
        adminToken,
        headraceHome: homeOverride,
        demoPool: flags.demo === true,
        probeIntervalMs: probeIntervalSec > 0 ? probeIntervalSec * 1000 : 0,
        ...(autoSyncIntervalMs !== undefined ? { autoSyncIntervalMs } : {}),
      };
      const gw = await startGateway(gatewayOpts);
      if (gw.accounts.length === 0) {
        io.stderr(
          "Warning: no accounts are connected, so completions return 503. Add one with 'headrace pool add', or use '--demo' for synthetic answers.",
        );
      } else if (gw.accounts.every((a) => a.quota.source === "mock" && !a.baseUrl)) {
        io.stderr("Warning: every account is synthetic, so completions return demo text.");
      }
      io.stdout(`Headrace gateway v${HEADRACE_VERSION} listening on ${gw.url}`);
      io.stdout(`  Dashboard:         ${gw.url}/`);
      io.stdout(`  OpenAI Gateway:    ${gw.url}/v1/chat/completions (SSE enabled)`);
      io.stdout(`  Anthropic Gateway: ${gw.url}/v1/messages (SSE + count_tokens enabled)`);
      io.stdout(`  Arena API:         ${gw.url}/api/arena`);
      io.stdout(`  Alerts API & SSE:  ${gw.url}/api/alerts (/api/alerts/events)`);
      io.stdout(`  Handoff API:       ${gw.url}/api/sessions/handoff`);
      io.stdout(`  History & ROI API: ${gw.url}/api/history`);
      io.stdout(`  Calibration API:   ${gw.url}/api/calibration`);
      io.stdout(`  Swarm Recipes API: ${gw.url}/api/recipes`);
      io.stdout(`  MCP JSON-RPC:      ${gw.url}/mcp (26 tools)`);
      io.stdout(`  Hive Memory API:   ${gw.url}/v1/hive/blackboard`);
      io.stdout(`  Hive Events SSE:   ${gw.url}/v1/hive/events`);
      io.stdout(`  Pool Status API:   ${gw.url}/api/pool/status`);
      io.stdout(`  Auth Health API:   ${gw.url}/api/auth/health`);
      io.stdout(`  Trajectories API:  ${gw.url}/api/routing/trajectories`);
      io.stdout(`  Reservations API:  ${gw.url}/api/routing/reservations`);
      io.stdout(`  Host Headroom API: ${gw.url}/api/host/headroom`);
      io.stdout(`  Savings Ledger:    ${gw.url}/api/savings (audit/series/export)`);
      if (managedTokenPath) {
        io.stdout(`  Auth Token File:   ${managedTokenPath} (0600, Bearer auth required)`);
      }
      io.stdout(`  DAG Runs API:      ${gw.url}/api/runs`);
      io.stdout(`  Session Radar API: ${gw.url}/api/radar`);
      const runtimeAutoSync =
        "getAutoSyncStatus" in gw && typeof gw.getAutoSyncStatus === "function"
          ? gw.getAutoSyncStatus()
          : undefined;
      const envAutoSyncRaw = process.env.HEADRACE_AUTOSYNC_INTERVAL_MS?.trim();
      const effectiveAutoSyncMs =
        runtimeAutoSync !== undefined
          ? runtimeAutoSync.enabled
            ? runtimeAutoSync.intervalMs
            : 0
          : (autoSyncIntervalMs ??
            (envAutoSyncRaw !== undefined && /^\d+$/.test(envAutoSyncRaw)
              ? Number(envAutoSyncRaw)
              : DEFAULT_DAEMON_AUTOSYNC_INTERVAL_MS));
      io.stdout(
        `  Auto-Sync:         ${effectiveAutoSyncMs > 0 ? `enabled (every ${Math.round(effectiveAutoSyncMs / 1000)}s)` : "disabled"}`,
      );
      io.stdout(
        `  Auth Persistence:  enabled (background zero-burn probe: ${probeIntervalSec > 0 ? `every ${probeIntervalSec}s` : "disabled"})`,
      );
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
    } catch (err) {
      io.stderr(err instanceof Error ? err.message : String(err));
      return 1;
    }
  }

  io.stderr(`Unknown command: ${cmd}. Run 'headrace help' for usage.`);
  return 1;
}
