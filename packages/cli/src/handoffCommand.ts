import os from "node:os";
import { AdapterRegistry, assertSafeModelId, validateUpstreamBaseUrl } from "@headrace/adapters";
import {
  HandoffSessionNotFoundError,
  type HeadraceStore,
  HiveMemoryStore,
  type LocalTelemetrySnapshot,
  QuotaReservationBook,
  type RecoverableSessionTool,
  type RecoverableStalledSession,
  RequestPacer,
  type RoutingPreset,
  type SessionHandoffExecutionResult,
  type SessionHandoffPlan,
  type TaskClass,
  type TrustTier,
  VALID_RECOVERABLE_SESSION_TOOLS,
  assertSafeAccountId,
  collectLocalTelemetry,
  discoverRecoverableStalledSessions,
  planSessionHandoff,
  projectSafeRecoverableSession,
  projectSafeSessionHandoffPlan,
  redactLocalPathsInTelemetryText,
  redactPotentialSecrets,
  scrubSensitiveTelemetryText,
} from "@headrace/core";
import { createHandoffService } from "@headrace/gateway";
import { resolveLocalGatewayBridgeTarget } from "./mcpStdio.js";
import type { CliCommandHelpers, CliCommandIo, CliRuntimeDeps } from "./v09Commands.js";

const MAX_GATEWAY_HANDOFF_RESPONSE_BYTES = 8 * 1024 * 1024;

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

export interface RunHandoffCommandParams {
  positionals: string[];
  flags: Record<string, string | boolean>;
  store: HeadraceStore;
  homeOverride?: string;
  io: CliCommandIo;
  helpers: CliCommandHelpers;
  deps?: CliRuntimeDeps & {
    antigravityBrainRoots?: string[];
  };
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

function makeMultilineContentScrubber(tokens: Array<string | undefined>): (text: string) => string {
  const active = tokens.filter((t): t is string => typeof t === "string" && t.length > 0);
  return (text: string): string => {
    let out = text;
    for (const tok of active) {
      out = out.split(tok).join("[REDACTED]");
    }
    return redactPotentialSecrets(out);
  };
}

function formatStalledSessionsText(
  scannedAt: string,
  sessions: readonly RecoverableStalledSession[],
): string[] {
  if (sessions.length === 0) {
    return [`No stalled sessions detected (scanned ${scannedAt}).`];
  }
  const lines: string[] = [
    `Recoverable Stalled Sessions (${sessions.length}, scanned ${scannedAt}):`,
  ];
  for (const s of sessions) {
    const target = s.recommendedAccountId
      ? `${s.recommendedAccountLabel ?? s.recommendedAccountId} (${s.recommendedModelId ?? "auto"}${s.recommendedPoolId ? `, ${s.recommendedPoolId} pool` : ""})`
      : "no healthy target";
    const source = s.sourceAccountLabel ?? s.sourceAccountId ?? s.provider;
    lines.push(
      `  • [${s.tool}] ${s.sessionId}  stop=${s.stopReason}  from=${source}  -> ${target}`,
    );
    lines.push(`    workspace=${s.workspaceId}  detail=${s.detail}`);
    if (s.handoffCommand) {
      lines.push(`    run: ${s.handoffCommand}`);
    }
  }
  return lines;
}

function formatHandoffPlanText(plan: SessionHandoffPlan): string[] {
  const s = plan.session;
  const r = plan.routing;
  const lines: string[] = [
    `Session Handoff Plan (${plan.planId})`,
    `  Session: ${s.tool} · ${s.sessionId} · stop=${s.stopReason} · workspace=${s.workspaceId}`,
    `  Source:  ${s.sourceAccountLabel ?? s.sourceAccountId ?? s.provider}${r.excludedPlanGroup ? ` (excluded planGroup: ${r.excludedPlanGroup})` : ""}`,
    `  Target:  ${r.selectedAccountId ? `${r.selectedAccountLabel ?? r.selectedAccountId} / ${r.selectedModelId ?? "auto"}${r.selectedPoolId ? ` [${r.selectedPoolId}]` : ""}` : "none available"}`,
    `  Reason:  ${r.explanation}`,
    `  Run:     ${plan.continuation.cliRunCommand}`,
    `  Copy:    ${plan.continuation.copyPasteCommand}`,
  ];
  if (plan.continuation.wrapCommand) {
    lines.push(`  Wrap:    ${plan.continuation.wrapCommand}`);
  }
  lines.push("", "--- Redacted Resume Prompt ---", plan.continuation.prompt);
  return lines;
}

/**
 * Executes `headrace handoff`:
 * - `headrace handoff --list [--hours <n>] [--preset <p>] [--gateway <url>] [--json]`
 * - `headrace handoff [sessionId] [--preset <p>] [--account <id>] [--model <m>] [--budget <400..6000>] [--record] [--gateway <url>] [--json]`
 * - `headrace handoff [sessionId] --run [--stream] [--preset <p>] [--account <id>] [--model <m>] [--record] [--gateway <url>] [--json]`
 */
export async function runHandoffCommand(params: RunHandoffCommandParams): Promise<number> {
  const { positionals, flags, store, homeOverride, io, helpers, deps } = params;
  const asJson = flags.json === true;
  const isList = flags.list === true;
  const isRun = flags.run === true;
  const isStream = flags.stream === true;
  const recordOnBlackboard = flags.record === true;
  const requireZeroDataRetention = flags["zero-retention"] === true;

  if (isList && isRun) {
    io.stderr("Flags '--list' and '--run' cannot be combined.");
    return 1;
  }

  const presetRes = helpers.validateEnumFlag<RoutingPreset>(
    flags.preset,
    helpers.validPresets,
    "preset",
    "drain_first",
  );
  if (!presetRes.ok) {
    io.stderr(presetRes.error);
    return 1;
  }
  const preset = presetRes.value;

  const taskClassRes = helpers.validateEnumFlag<TaskClass>(
    flags.class,
    VALID_TASK_CLASSES,
    "class",
    "backend_implementation",
  );
  if (!taskClassRes.ok) {
    io.stderr(taskClassRes.error);
    return 1;
  }
  const taskClass = taskClassRes.value;

  const trustRes = helpers.validateEnumFlag<TrustTier>(
    flags.trust,
    helpers.validTrustTiers,
    "trust",
    "private",
  );
  if (!trustRes.ok) {
    io.stderr(trustRes.error);
    return 1;
  }
  const maxTrustTier = trustRes.value;

  let toolFilter: RecoverableSessionTool | undefined;
  if (flags.tool !== undefined) {
    if (
      typeof flags.tool !== "string" ||
      !VALID_RECOVERABLE_SESSION_TOOLS.has(flags.tool as RecoverableSessionTool)
    ) {
      io.stderr("Flag '--tool' must be one of: claude, codex, antigravity.");
      return 1;
    }
    toolFilter = flags.tool as RecoverableSessionTool;
  }

  let windowHours: number | undefined;
  if (flags.hours !== undefined) {
    const parsedHours = helpers.parseStrictIntFlag(flags.hours, "hours", 1, 720);
    if (!parsedHours.ok) {
      io.stderr(parsedHours.error);
      return 1;
    }
    windowHours = parsedHours.value;
  }

  let tokenBudget: number | undefined;
  if (flags.budget !== undefined) {
    const parsedBudget = helpers.parseStrictIntFlag(flags.budget, "budget", 400, 6_000);
    if (!parsedBudget.ok) {
      io.stderr(parsedBudget.error);
      return 1;
    }
    tokenBudget = parsedBudget.value;
  }

  let preferredAccountId: string | undefined;
  if (flags.account !== undefined) {
    if (typeof flags.account !== "string" || !flags.account.trim()) {
      io.stderr("Flag '--account' requires a valid account ID.");
      return 1;
    }
    try {
      preferredAccountId = assertSafeAccountId(flags.account);
    } catch (err) {
      io.stderr(err instanceof Error ? err.message : "Invalid '--account' value.");
      return 1;
    }
  }

  let preferredModel: string | undefined;
  if (flags.model !== undefined) {
    if (typeof flags.model !== "string" || !flags.model.trim()) {
      io.stderr("Flag '--model' requires a valid model ID.");
      return 1;
    }
    try {
      preferredModel = assertSafeModelId(flags.model.trim());
    } catch (err) {
      io.stderr(err instanceof Error ? err.message : "Invalid '--model' value.");
      return 1;
    }
  }

  const goalOverride =
    typeof flags.goal === "string" && flags.goal.trim() ? flags.goal.trim() : undefined;

  const sessionId = positionals[0]?.trim() || undefined;
  const userHomeDir = deps?.watchEnv?.HOME || os.homedir();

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
    const adminTokenFile =
      typeof flags["admin-token-file"] === "string" ? flags["admin-token-file"].trim() : undefined;
    const plistDir =
      typeof flags["plist-dir"] === "string" && flags["plist-dir"].trim()
        ? flags["plist-dir"].trim()
        : undefined;

    let target: ReturnType<typeof resolveLocalGatewayBridgeTarget>;
    try {
      target = resolveLocalGatewayBridgeTarget({
        gatewayUrl: rawGatewayUrl,
        authTokenFile,
        adminTokenFile,
        allowAdmin: isRun,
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

    const scrub = makeScrubber([target.authToken, target.adminToken], userHomeDir);
    const scrubContent = makeMultilineContentScrubber([target.authToken, target.adminToken]);
    const fetchFn = deps?.fetch ?? fetch;
    const headers: Record<string, string> = {};
    if (target.authToken) headers.authorization = `Bearer ${target.authToken}`;
    if (isRun && target.adminToken) headers["x-headrace-admin-token"] = target.adminToken;

    try {
      if (isList) {
        const qs = new URLSearchParams();
        qs.set("preset", preset);
        if (windowHours !== undefined) qs.set("windowHours", String(windowHours));
        if (toolFilter !== undefined) qs.set("tool", toolFilter);
        const res = await fetchFn(`${target.url}/api/sessions/handoff?${qs.toString()}`, {
          method: "GET",
          headers,
          redirect: "error",
          signal: io.signal,
        });
        const text = await readBoundedResponseText(res, MAX_GATEWAY_HANDOFF_RESPONSE_BYTES);
        const parsed = text.trim()
          ? (JSON.parse(text) as {
              scannedAt?: string;
              stalledSessions?: RecoverableStalledSession[];
              error?: string;
            })
          : {};
        if (!res.ok) {
          io.stderr(scrub(parsed.error ?? `Gateway returned HTTP ${res.status}.`));
          return 1;
        }
        const safePayload = {
          scannedAt: parsed.scannedAt ?? new Date().toISOString(),
          stalledSessions: (parsed.stalledSessions ?? [])
            .filter((s) => !toolFilter || s.tool === toolFilter)
            .map((s) => projectSafeRecoverableSession(s, userHomeDir)),
        };
        if (asJson) {
          io.stdout(JSON.stringify(safePayload, null, 2));
        } else {
          for (const line of formatStalledSessionsText(
            safePayload.scannedAt,
            safePayload.stalledSessions,
          )) {
            io.stdout(line);
          }
        }
        return 0;
      }

      const bodyPayload: Record<string, unknown> = {
        preset,
        taskClass,
        maxTrustTier,
        ...(sessionId ? { sessionId } : {}),
        ...(toolFilter ? { tool: toolFilter } : {}),
        ...(goalOverride ? { goalOverride } : {}),
        ...(preferredAccountId ? { preferredAccountId } : {}),
        ...(preferredModel ? { preferredModel } : {}),
        ...(tokenBudget !== undefined ? { tokenBudget } : {}),
        ...(windowHours !== undefined ? { windowHours } : {}),
        ...(requireZeroDataRetention ? { requireZeroDataRetention: true } : {}),
        ...(recordOnBlackboard ? { recordOnBlackboard: true } : {}),
        ...(isRun ? { execute: true } : {}),
      };

      const res = await helpers.withSigintAbort(
        (signal) =>
          fetchFn(`${target.url}/api/sessions/handoff`, {
            method: "POST",
            headers: {
              ...headers,
              "content-type": "application/json",
            },
            body: JSON.stringify(bodyPayload),
            redirect: "error",
            signal,
          }),
        io.signal,
      );
      const text = await readBoundedResponseText(res, MAX_GATEWAY_HANDOFF_RESPONSE_BYTES);
      const parsed = text.trim() ? (JSON.parse(text) as Record<string, unknown>) : {};
      if (!res.ok) {
        io.stderr(
          scrub(
            typeof parsed.error === "string"
              ? parsed.error
              : `Gateway returned HTTP ${res.status}.`,
          ),
        );
        return 1;
      }

      if (isRun) {
        const plan = parsed.plan as SessionHandoffPlan;
        const execution = parsed.execution as SessionHandoffExecutionResult;
        const safePlan = projectSafeSessionHandoffPlan(plan, userHomeDir);
        const safeExecution: SessionHandoffExecutionResult = {
          ...execution,
          ...(execution.content ? { content: scrubContent(execution.content) } : {}),
          ...(execution.error ? { error: scrub(execution.error) } : {}),
        };
        if (asJson) {
          io.stdout(JSON.stringify({ plan: safePlan, execution: safeExecution }, null, 2));
        } else if (safeExecution.ok) {
          io.stdout(
            `Handoff executed on ${safeExecution.accountLabel ?? safeExecution.accountId} / ${safeExecution.modelId} (attempts=${safeExecution.attempts}, ${safeExecution.durationMs}ms)`,
          );
          if (safeExecution.content) {
            io.stdout(safeExecution.content);
          }
        } else {
          io.stderr(safeExecution.error ?? "Session handoff execution failed.");
        }
        return safeExecution.ok ? 0 : 1;
      }

      const safePlan = projectSafeSessionHandoffPlan(
        parsed as unknown as SessionHandoffPlan,
        userHomeDir,
      );
      if (asJson) {
        io.stdout(JSON.stringify(safePlan, null, 2));
      } else {
        for (const line of formatHandoffPlanText(safePlan)) {
          io.stdout(line);
        }
      }
      return 0;
    } catch (err) {
      io.stderr(scrub(err instanceof Error ? err.message : String(err)));
      return 1;
    }
  }

  // Direct Local Mode
  const nowMs = deps?.nowMs ? deps.nowMs() : Date.now();
  const { pool, authBroker, trajectoryTracker, customModels } = helpers.loadHydratedPoolContext(
    store,
    nowMs,
  );
  const quotaReservations = new QuotaReservationBook();
  const hiveStore = new HiveMemoryStore(store);
  const scrubLocal = makeScrubber([], userHomeDir);

  const loadTelemetryIfNeeded = async (opts?: {
    refresh?: boolean;
    windowHours?: number;
  }): Promise<LocalTelemetrySnapshot | undefined> => {
    if (deps?.collectLocalTelemetry) {
      return deps.collectLocalTelemetry({
        pool,
        homeDir: userHomeDir,
        windowHours: opts?.windowHours ?? windowHours,
        nowMs,
      });
    }
    if (deps?.radarScanRoots || deps?.antigravityBrainRoots) {
      return undefined;
    }
    return collectLocalTelemetry({
      pool,
      homeDir: userHomeDir,
      windowHours: opts?.windowHours ?? windowHours,
      nowMs,
    });
  };

  const routerOptions = {
    nowMs,
    observations: store.loadObservations(),
    customModelCatalog: customModels.models,
    customBenchmarkPriors: customModels.benchmarkPriors,
    trajectories: trajectoryTracker.forecastPool(pool, nowMs),
    providerHealthMultipliers: authBroker.getProviderHealthMultipliers(nowMs),
    quotaReservations,
  };

  try {
    if (isList) {
      const telemetry = await loadTelemetryIfNeeded({ windowHours });
      const discovered = await discoverRecoverableStalledSessions({
        pool,
        telemetry,
        homeDir: userHomeDir,
        scanRoots: deps?.radarScanRoots,
        antigravityBrainRoots: deps?.antigravityBrainRoots,
        windowHours,
        preset,
        routerOptions,
        nowMs,
      });
      const filteredSessions = toolFilter
        ? discovered.stalledSessions.filter((s) => s.tool === toolFilter)
        : discovered.stalledSessions;
      const safeResult = {
        scannedAt: discovered.scannedAt,
        stalledSessions: filteredSessions.map((s) => projectSafeRecoverableSession(s, userHomeDir)),
      };
      if (asJson) {
        io.stdout(JSON.stringify(safeResult, null, 2));
      } else {
        for (const line of formatStalledSessionsText(
          safeResult.scannedAt,
          safeResult.stalledSessions,
        )) {
          io.stdout(line);
        }
      }
      return 0;
    }

    if (!isRun) {
      const telemetry = await loadTelemetryIfNeeded({ windowHours });
      const plan = await planSessionHandoff({
        pool,
        telemetry,
        homeDir: userHomeDir,
        scanRoots: deps?.radarScanRoots,
        antigravityBrainRoots: deps?.antigravityBrainRoots,
        windowHours,
        preset,
        routerOptions,
        sessionId,
        tool: toolFilter,
        goalOverride,
        taskClass,
        preferredAccountId,
        preferredModel,
        tokenBudget,
        maxTrustTier,
        requireZeroDataRetention,
        hiveStore,
        recordOnBlackboard,
        allowLocalCwd: true,
        nowMs,
      });
      const safePlan = projectSafeSessionHandoffPlan(plan, userHomeDir);
      if (asJson) {
        io.stdout(JSON.stringify(safePlan, null, 2));
      } else {
        for (const line of formatHandoffPlanText(safePlan)) {
          io.stdout(line);
        }
      }
      return 0;
    }

    // Direct local live `--run` via shared HandoffService failover engine!
    const adapters =
      deps?.adapters ?? new AdapterRegistry(undefined, { headraceHome: store.homeDir });
    const pacer = new RequestPacer();
    const service = createHandoffService({
      getAccounts: () => pool,
      store,
      hiveStore,
      authBroker,
      adapters,
      pacer,
      quotaReservations,
      trajectoryTracker,
      getLocalTelemetry: async (opts) => {
        const telemetry = await loadTelemetryIfNeeded(opts);
        if (telemetry) return telemetry;
        if (deps?.radarScanRoots) {
          return {
            capturedAt: new Date(nowMs).toISOString(),
            providers: [],
            activeSessions: [],
            stalledSessions: [],
            usageByModel: [],
            totalEstimatedCostUsd: 0,
            ollamaModels: [],
            ollamaLoadedModels: [],
            advisories: [],
          };
        }
        return undefined as unknown as LocalTelemetrySnapshot;
      },
      radarScanRoots: deps?.radarScanRoots,
      antigravityBrainRoots: deps?.antigravityBrainRoots,
      homeDir: userHomeDir,
      nowMs: deps?.nowMs,
    });

    let streamedAny = false;
    const streamCallbacks =
      isStream && !asJson
        ? {
            onDelta: (delta: string) => {
              if (!delta) return;
              streamedAny = true;
              const safeDelta = redactPotentialSecrets(delta);
              if (io.stdoutRaw) {
                io.stdoutRaw(safeDelta);
              } else {
                io.stdout(safeDelta);
              }
            },
          }
        : undefined;

    const result = await helpers.withSigintAbort(
      (signal) =>
        service.executeHandoff(
          {
            sessionId,
            tool: toolFilter,
            goalOverride,
            preset,
            taskClass,
            preferredAccountId,
            preferredModel,
            tokenBudget,
            maxTrustTier,
            requireZeroDataRetention,
            recordOnBlackboard,
            windowHours,
            execute: true,
          },
          signal,
          streamCallbacks,
        ),
      io.signal,
    );

    const endNowMs = deps?.nowMs ? deps.nowMs() : Date.now();
    await authBroker.saveToStore(store, pool, trajectoryTracker, endNowMs);

    const safePlan = projectSafeSessionHandoffPlan(result.plan, userHomeDir);
    const safeExec: SessionHandoffExecutionResult = {
      ...result.execution,
      ...(result.execution.content
        ? { content: redactPotentialSecrets(result.execution.content) }
        : {}),
      ...(result.execution.error ? { error: scrubLocal(result.execution.error) } : {}),
    };

    if (asJson) {
      io.stdout(JSON.stringify({ plan: safePlan, execution: safeExec }, null, 2));
      return safeExec.ok ? 0 : 1;
    }

    if (safeExec.ok) {
      if (streamedAny) {
        if (io.stdoutRaw) io.stdoutRaw("\n");
      } else {
        io.stdout(
          `Handoff executed on ${safeExec.accountLabel ?? safeExec.accountId} / ${safeExec.modelId} (attempts=${safeExec.attempts}, ${safeExec.durationMs}ms)`,
        );
        if (safeExec.content) {
          io.stdout(safeExec.content);
        }
      }
      return 0;
    }

    io.stderr(safeExec.error ?? "Session handoff execution failed.");
    return 1;
  } catch (err) {
    if (err instanceof HandoffSessionNotFoundError) {
      io.stderr(scrubLocal(err.message));
      return 1;
    }
    io.stderr(scrubLocal(err instanceof Error ? err.message : String(err)));
    return 1;
  }
}
