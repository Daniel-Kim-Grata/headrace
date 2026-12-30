import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import os from "node:os";
import type { AdapterRegistry, CompletionMessage, CompletionRequest } from "@headrace/adapters";
import {
  type AccountRecord,
  type AuthBroker,
  type BatchItemResult,
  type BatchPlanReport,
  type BatchRequest,
  type BatchRunResponse,
  type BatchStreamStartEvent,
  BatchValidationError,
  type GuardrailEvaluationResult,
  type GuardrailsConfig,
  type HeadraceStore,
  MAX_BATCH_BYTES,
  MAX_BATCH_CONCURRENCY,
  MAX_BATCH_OUTPUT_BYTES,
  type QuotaReservationBook,
  type QuotaReservationHandle,
  type QuotaTrajectoryTracker,
  type RequestPacer,
  type RoutingProfile,
  type TrafficClass,
  buildBatchRunSummary,
  buildDryRunBatchResults,
  buildSpilloverLedgerEntry,
  computeBatchItemCost,
  computePlanGroupCaps,
  formatBatchResultJsonlLine,
  hasPoolScopedQuota,
  maskBatchKeyForError,
  mergeQuotaSnapshot,
  normalizePlanGroup,
  normalizePoolId,
  planBatchExecution,
  projectSafeBatchItemResult,
  projectSafeBatchPlan,
  resolveBatchItemRoutingRequest,
  routeTask,
  scrubBatchText,
  truncateUtf8Bytes,
  validateBatchRequest,
} from "@headrace/core";
import { recordFailoverWithDualPoolAwareness } from "@headrace/sandboxes";

export interface BatchHostHeadroomEvaluation {
  admitted: boolean;
  reasons: string[];
  snapshot?: {
    cpuCount?: number;
    loadPerCpu?: number;
    loadAvg1m?: number;
    freeMemoryFraction?: number;
    memoryFreePercent?: number;
    swapUsedFraction?: number;
    swapUsedPercent?: number;
    freeMemMb?: number;
    freeDiskGb?: number;
  };
}

export interface BatchServiceDeps {
  accounts: AccountRecord[];
  getAccounts: () => readonly AccountRecord[];
  store: HeadraceStore;
  authBroker: AuthBroker;
  adapters: AdapterRegistry;
  pacer: RequestPacer;
  quotaReservations: QuotaReservationBook;
  trajectoryTracker: QuotaTrajectoryTracker;
  getProfile: (id: string) => RoutingProfile | null;
  getGuardrailsConfig: () => GuardrailsConfig;
  getCurrentSpend: (atMs: number) => { dailyUsd: number; monthlyUsd: number };
  evaluateGuardrails: (input: {
    trafficClass?: TrafficClass;
    nowMs?: number;
  }) => GuardrailEvaluationResult;
  getHostHeadroom: (atMs: number) => BatchHostHeadroomEvaluation;
  onStateMutated?: () => void;
  homeDir?: string;
  nowMs?: () => number;
  planGroupConcurrencyCaps?: Record<string, number>;
  headroomRecheckEvery?: number;
  headroomRecheckIntervalMs?: number;
}

export interface BatchHttpHelpers {
  sendJson: (
    res: ServerResponse,
    statusCode: number,
    body: unknown,
    extraHeaders?: Record<string, string>,
  ) => void;
  readJsonBody: (req: IncomingMessage, maxBytes?: number) => Promise<Record<string, unknown>>;
  assertAdminAuthorized: (req: IncomingMessage) => void;
}

export interface BatchService {
  handleHttpRequest(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    helpers: BatchHttpHelpers,
  ): Promise<boolean>;
  close(): Promise<void>;
}

const BATCH_BASE_PATH = "/api/batch";
const BATCH_PLAN_PATH = "/api/batch/plan";
const BATCH_RUN_PATH = "/api/batch/run";

const MAX_ACTIVE_BATCHES = 4;
const NDJSON_BACKPRESSURE_MAX_BYTES = 256 * 1024;
const DEFAULT_HEADROOM_RECHECK_EVERY = 4;
const DEFAULT_HEADROOM_RECHECK_INTERVAL_MS = 5_000;

const SAFE_HEADERS: Record<string, string> = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
};

const FORBIDDEN_PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const FORBIDDEN_HOST_PATH_KEYS = new Set([
  "cwd",
  "home",
  "path",
  "homedir",
  "workspacepath",
  "repodir",
  "configdir",
  "outpath",
  "headracehome",
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function decodeStrictQueryComponent(raw: string): { ok: true; value: string } | { ok: false } {
  try {
    return { ok: true, value: decodeURIComponent(raw.replace(/\+/g, " ")) };
  } catch {
    return { ok: false };
  }
}

/**
 * Strictly validates BOTH `url.search` and `req.url` against an empty query allowlist.
 * Rejects bare `?`, empty segments, malformed `%`, duplicate/case-variant keys, prototype keys,
 * host-path keys, and all unknown query parameters with masked, zero-PII `400` errors.
 */
function validateEmptyBatchQueryParams(
  url: URL,
  rawReqUrl: string | undefined,
  homeDir: string,
): { ok: true } | { ok: false; error: string } {
  if (url.search.length === 0) {
    if (typeof rawReqUrl === "string" && rawReqUrl.includes("?")) {
      return { ok: false, error: "Empty query string is not allowed on this endpoint." };
    }
    if (url.searchParams.size > 0) {
      return { ok: false, error: "Query parameters are not allowed on this endpoint." };
    }
    return { ok: true };
  }

  const rawQuery = url.search.startsWith("?") ? url.search.slice(1) : url.search;
  if (rawQuery.length === 0) {
    return { ok: false, error: "Empty query string is not allowed on this endpoint." };
  }

  let firstUnknownKey: string | null = null;
  const seenLowerKeys = new Set<string>();
  const segments = rawQuery.split("&");

  for (const segment of segments) {
    if (segment.length === 0) {
      return { ok: false, error: "Empty query parameter segment is not allowed." };
    }
    const eqIdx = segment.indexOf("=");
    const rawKey = eqIdx >= 0 ? segment.slice(0, eqIdx) : segment;
    const rawVal = eqIdx >= 0 ? segment.slice(eqIdx + 1) : "";

    const decodedKey = decodeStrictQueryComponent(rawKey);
    const decodedVal = decodeStrictQueryComponent(rawVal);
    if (!decodedKey.ok || !decodedVal.ok) {
      return { ok: false, error: "Malformed percent-encoding in query string." };
    }

    const key = decodedKey.value;
    const lower = key.trim().toLowerCase();
    if (!key.trim()) {
      return { ok: false, error: "Empty query parameter key is not allowed." };
    }
    if (FORBIDDEN_PROTO_KEYS.has(key) || FORBIDDEN_PROTO_KEYS.has(lower)) {
      return {
        ok: false,
        error: `Forbidden prototype query parameter ${maskBatchKeyForError(key, homeDir)}.`,
      };
    }
    if (FORBIDDEN_HOST_PATH_KEYS.has(lower)) {
      return {
        ok: false,
        error: `Forbidden host-path query parameter ${maskBatchKeyForError(key, homeDir)} is not allowed.`,
      };
    }
    if (seenLowerKeys.has(lower)) {
      return {
        ok: false,
        error: `Duplicate query parameter ${maskBatchKeyForError(key, homeDir)} is not allowed.`,
      };
    }
    seenLowerKeys.add(lower);
    if (firstUnknownKey === null) {
      firstUnknownKey = key;
    }
  }

  return {
    ok: false,
    error:
      firstUnknownKey !== null
        ? `Unknown query parameter ${maskBatchKeyForError(firstUnknownKey, homeDir)} is not allowed on this endpoint.`
        : "Query parameters are not allowed on this endpoint.",
  };
}

function sendMethodNotAllowed(
  res: ServerResponse,
  helpers: BatchHttpHelpers,
  homeDir: string,
): void {
  if (typeof res.setHeader === "function") {
    res.setHeader("Allow", "POST");
  }
  helpers.sendJson(
    res,
    405,
    { error: scrubBatchText("Method not allowed on this batch endpoint. Use POST.", homeDir) },
    {
      ...SAFE_HEADERS,
      allow: "POST",
    },
  );
}

function isDisqualifiedByGuardrails(disqualified: ReadonlyArray<{ reasonCode: string }>): boolean {
  return disqualified.some(
    (d) =>
      d.reasonCode === "guardrail_budget_blocked" || d.reasonCode === "guardrail_reserve_floor",
  );
}

function safeScrubError(err: unknown, homeDir: string, fallback: string): string {
  const raw = err instanceof Error ? err.message : String(err ?? "");
  return scrubBatchText(raw, homeDir) || fallback;
}

/**
 * Creates the Parallel Quota-Aware Batch / Fan-Out Runner HTTP service.
 *
 * Routes:
 * - `POST /api/batch/plan` (standard gateway auth; zero upstream calls, zero state mutations)
 * - `POST /api/batch/run` (fail-closed pre-parse admin auth; supports `dryRun` and `stream` NDJSON)
 */
export function createBatchService(deps: BatchServiceDeps): BatchService {
  const homeDir = deps.homeDir ?? deps.store.homeDir ?? os.homedir();
  const nowFn = deps.nowMs ?? (() => Date.now());
  const recheckEvery = Math.max(1, deps.headroomRecheckEvery ?? DEFAULT_HEADROOM_RECHECK_EVERY);
  const recheckIntervalMs = Math.max(
    1,
    deps.headroomRecheckIntervalMs ?? DEFAULT_HEADROOM_RECHECK_INTERVAL_MS,
  );

  let closed = false;
  let closePromise: Promise<void> | null = null;
  const activeBatchControllers = new Set<AbortController>();
  const activeBatchPromises = new Set<Promise<void>>();

  const buildPlan = (request: BatchRequest, atMs: number): BatchPlanReport => {
    const activeAccounts = [...deps.getAccounts()];
    deps.authBroker.reconcileClock(activeAccounts, atMs);
    const customModels = deps.store.loadCustomModels();
    const trajectories = deps.trajectoryTracker.forecastPool(activeAccounts, atMs);
    const guardrailsConfig = deps.getGuardrailsConfig();
    const currentSpend = deps.getCurrentSpend(atMs);
    const guardrailEvaluation = deps.evaluateGuardrails({
      trafficClass: request.trafficClass,
      nowMs: atMs,
    });
    const headroom = deps.getHostHeadroom(atMs);

    return planBatchExecution({
      accounts: activeAccounts,
      request,
      nowMs: atMs,
      homeDir,
      headroom,
      guardrailsConfig,
      currentSpend,
      guardrailEvaluation,
      resolveProfile: deps.getProfile,
      quotaReservations: deps.quotaReservations,
      trajectories,
      observations: deps.store.loadObservations(),
      customModelCatalog: customModels.models,
      customBenchmarkPriors: customModels.benchmarkPriors,
      providerHealthMultipliers: deps.authBroker.getProviderHealthMultipliers(atMs),
      planGroupConcurrencyCaps: deps.planGroupConcurrencyCaps,
    });
  };

  const readAndValidateBody = async (
    req: IncomingMessage,
    res: ServerResponse,
    helpers: BatchHttpHelpers,
  ): Promise<BatchRequest | null> => {
    let rawBody: Record<string, unknown>;
    try {
      rawBody = await helpers.readJsonBody(req, MAX_BATCH_BYTES);
    } catch (err) {
      const status =
        typeof (err as { statusCode?: unknown })?.statusCode === "number"
          ? (err as { statusCode: number }).statusCode
          : 400;
      const msg =
        status < 500
          ? safeScrubError(err, homeDir, "Invalid JSON body.")
          : "Internal server error.";
      helpers.sendJson(res, status, { error: msg }, SAFE_HEADERS);
      return null;
    }

    if (closed) {
      helpers.sendJson(res, 503, { error: "Batch service is shutting down." }, SAFE_HEADERS);
      return null;
    }

    if (!isPlainObject(rawBody)) {
      helpers.sendJson(
        res,
        400,
        { error: "Request body must be a plain JSON object." },
        SAFE_HEADERS,
      );
      return null;
    }

    // Enforce MAX_BATCH_BYTES even when caller's readJsonBody uses a larger default cap.
    try {
      const serializedBytes = Buffer.byteLength(JSON.stringify(rawBody), "utf8");
      if (serializedBytes > MAX_BATCH_BYTES) {
        helpers.sendJson(
          res,
          413,
          { error: `Batch request body exceeds ${MAX_BATCH_BYTES}-byte limit.` },
          SAFE_HEADERS,
        );
        return null;
      }
    } catch {
      helpers.sendJson(res, 400, { error: "Invalid JSON body." }, SAFE_HEADERS);
      return null;
    }

    try {
      return validateBatchRequest(rawBody, homeDir);
    } catch (err) {
      if (err instanceof BatchValidationError) {
        helpers.sendJson(
          res,
          400,
          { error: safeScrubError(err, homeDir, "Invalid batch request.") },
          SAFE_HEADERS,
        );
        return null;
      }
      helpers.sendJson(res, 500, { error: "Internal server error." }, SAFE_HEADERS);
      return null;
    }
  };

  const executeBatchRun = async (
    req: IncomingMessage,
    res: ServerResponse,
    request: BatchRequest,
    helpers: BatchHttpHelpers,
  ): Promise<void> => {
    const startedMs = nowFn();
    const batchId = `batch_${randomUUID().slice(0, 12)}`;
    const plan = buildPlan(request, startedMs);
    const safePlan = projectSafeBatchPlan(plan, homeDir);

    let streamClosed = false;

    const emitNdjson = (
      batchAbort: AbortController,
      event: BatchStreamStartEvent | BatchItemResult | ReturnType<typeof buildBatchRunSummary>,
    ): boolean => {
      if (streamClosed || res.writableEnded || res.destroyed || batchAbort.signal.aborted) {
        return false;
      }
      if (
        typeof res.writableLength === "number" &&
        res.writableLength > NDJSON_BACKPRESSURE_MAX_BYTES
      ) {
        streamClosed = true;
        batchAbort.abort(new Error("NDJSON client backpressure exceeded."));
        return false;
      }
      const line = `${formatBatchResultJsonlLine(event, homeDir)}\n`;
      try {
        res.write(line);
      } catch {
        streamClosed = true;
        if (!batchAbort.signal.aborted) {
          batchAbort.abort(new Error("NDJSON stream write failed."));
        }
        return false;
      }
      if (
        typeof res.writableLength === "number" &&
        res.writableLength > NDJSON_BACKPRESSURE_MAX_BYTES
      ) {
        streamClosed = true;
        batchAbort.abort(new Error("NDJSON client backpressure exceeded."));
        return false;
      }
      return true;
    };

    const startStreamIfRequested = (batchAbort: AbortController): boolean => {
      if (!request.stream) return true;
      if (streamClosed || res.headersSent || res.writableEnded || res.destroyed) return false;
      try {
        res.writeHead(200, {
          "content-type": "application/x-ndjson; charset=utf-8",
          ...SAFE_HEADERS,
        });
      } catch {
        streamClosed = true;
        if (!batchAbort.signal.aborted) {
          batchAbort.abort(new Error("NDJSON stream writeHead failed."));
        }
        return false;
      }
      return emitNdjson(batchAbort, {
        type: "start",
        schemaVersion: 1,
        batchId,
        startedAt: new Date(startedMs).toISOString(),
        totalItems: request.items.length,
        requestedConcurrency: safePlan.requestedConcurrency,
        effectiveConcurrency: safePlan.effectiveConcurrency,
        trafficClass: request.trafficClass,
        dryRun: request.dryRun,
      });
    };

    // Dry-run OR initial headroom denial -> zero upstream calls, zero state mutations.
    if (request.dryRun || safePlan.headroomBlocked) {
      const dummyAbort = new AbortController();
      const results = buildDryRunBatchResults(safePlan, homeDir);
      const completedMs = nowFn();
      const summary = buildBatchRunSummary({
        batchId,
        plan: safePlan,
        results,
        dryRun: request.dryRun,
        startedAtMs: startedMs,
        completedAtMs: completedMs,
        homeDir,
      });

      if (request.stream) {
        if (startStreamIfRequested(dummyAbort)) {
          for (const itemRes of results) {
            if (!emitNdjson(dummyAbort, itemRes)) break;
          }
          emitNdjson(dummyAbort, summary);
          if (!res.writableEnded && !res.destroyed) {
            try {
              res.end();
            } catch {
              streamClosed = true;
            }
          }
        }
        return;
      }

      const response: BatchRunResponse = {
        schemaVersion: 1,
        batchId,
        plan: safePlan,
        results,
        summary,
      };
      helpers.sendJson(res, 200, response, SAFE_HEADERS);
      return;
    }

    if (activeBatchControllers.size >= MAX_ACTIVE_BATCHES) {
      helpers.sendJson(
        res,
        429,
        {
          error: `Maximum concurrent batch runs (${MAX_ACTIVE_BATCHES}) reached; wait for an active batch to finish.`,
        },
        SAFE_HEADERS,
      );
      return;
    }

    const batchAbort = new AbortController();
    activeBatchControllers.add(batchAbort);

    const onResClose = () => {
      if (!res.writableEnded) {
        streamClosed = true;
        batchAbort.abort(new Error("Client disconnected."));
      }
    };
    const onReqAborted = () => {
      batchAbort.abort(new Error("Client aborted request."));
    };
    if (typeof res.on === "function") {
      res.on("close", onResClose);
    }
    if (typeof req.on === "function") {
      req.on("aborted", onReqAborted);
    }

    const customModels = deps.store.loadCustomModels();
    const resolvedItems = request.items.map((item) => ({
      item,
      resolved: resolveBatchItemRoutingRequest(item, request, deps.getProfile, homeDir),
    }));

    const results = new Array<BatchItemResult>(request.items.length);
    const extraAdvisories: string[] = [];

    let nextIndex = 0;
    let inFlightCount = 0;
    let completionsSinceHeadroomCheck = 0;
    let lastHeadroomCheckMs = startedMs;
    let headroomHalted = false;
    let headroomHaltReason = "";
    let failFastTripped = false;
    const slotWaiters = new Set<() => void>();

    const notifySlotReleased = (): void => {
      if (slotWaiters.size === 0) return;
      const pending = [...slotWaiters];
      slotWaiters.clear();
      for (const wake of pending) {
        wake();
      }
    };

    const waitForSlotRelease = (signal: AbortSignal): Promise<void> => {
      if (signal.aborted) return Promise.resolve();
      return new Promise<void>((resolve) => {
        const done = () => {
          signal.removeEventListener("abort", onAbort);
          slotWaiters.delete(done);
          resolve();
        };
        const onAbort = () => done();
        slotWaiters.add(done);
        signal.addEventListener("abort", onAbort, { once: true });
      });
    };

    const recordAndMaybeStream = (rawResult: BatchItemResult): void => {
      const safeResult = projectSafeBatchItemResult(rawResult, homeDir);
      results[safeResult.index] = safeResult;
      if (request.stream) {
        emitNdjson(batchAbort, safeResult);
      }
    };

    const makeSkippedResult = (
      itemIdx: number,
      status: BatchItemResult["status"],
      error?: string,
    ): BatchItemResult => {
      const entry = resolvedItems[itemIdx];
      return {
        type: "item",
        index: entry ? entry.item.index : itemIdx,
        id: entry ? entry.item.id : `item-${String(itemIdx + 1).padStart(3, "0")}`,
        status,
        taskClass: entry ? entry.resolved.taskClass : "backend_implementation",
        weight: entry ? entry.resolved.weight : "medium",
        latencyMs: 0,
        queueWaitMs: 0,
        usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
        estimatedUsd: 0,
        estimatedAvoidedPaygUsd: 0,
        ...(error ? { error } : {}),
      };
    };

    const checkPeriodicHeadroom = (atMs: number): void => {
      if (headroomHalted) return;
      if (
        completionsSinceHeadroomCheck >= recheckEvery ||
        atMs - lastHeadroomCheckMs >= recheckIntervalMs
      ) {
        completionsSinceHeadroomCheck = 0;
        lastHeadroomCheckMs = atMs;
        const evalNow = deps.getHostHeadroom(atMs);
        if (!evalNow.admitted) {
          headroomHalted = true;
          headroomHaltReason =
            (evalNow.reasons ?? [])
              .map((r) => scrubBatchText(r, homeDir))
              .filter(Boolean)
              .join("; ") || "Host headroom admission denied mid-batch.";
          extraAdvisories.push(`Batch halted mid-run by host headroom: ${headroomHaltReason}`);
        }
      }
    };

    const runPromise = (async () => {
      if (request.stream) {
        if (!startStreamIfRequested(batchAbort)) {
          if (!res.writableEnded && !res.destroyed) {
            res.end();
          }
          return;
        }
      }

      const workerCount = Math.max(
        1,
        Math.min(safePlan.effectiveConcurrency, request.items.length, MAX_BATCH_CONCURRENCY),
      );
      const timeoutMs = request.timeoutSec * 1000;

      const workerLoop = async (): Promise<void> => {
        while (true) {
          const itemIdx = nextIndex;
          nextIndex += 1;
          if (itemIdx >= resolvedItems.length) return;

          const entry = resolvedItems[itemIdx];
          if (!entry) return;
          const { item, resolved } = entry;

          // Acquire a routed account + planGroup slot + quota reservation synchronously.
          let acquired: {
            account: AccountRecord;
            modelId: string;
            poolId?: string;
            planGroup?: string;
            reservations: QuotaReservationHandle[];
          } | null = null;

          while (!acquired) {
            if (closed || batchAbort.signal.aborted) {
              recordAndMaybeStream(
                makeSkippedResult(itemIdx, "cancelled", "Batch execution cancelled."),
              );
              break;
            }
            if (failFastTripped) {
              recordAndMaybeStream(
                makeSkippedResult(
                  itemIdx,
                  "skipped_fail_fast",
                  "Skipped because an earlier item failed under failFast mode.",
                ),
              );
              break;
            }

            const dispatchMs = nowFn();
            checkPeriodicHeadroom(dispatchMs);
            if (headroomHalted) {
              recordAndMaybeStream(
                makeSkippedResult(itemIdx, "skipped_headroom", headroomHaltReason),
              );
              break;
            }

            const activeAccounts = [...deps.getAccounts()];
            deps.authBroker.reconcileClock(activeAccounts, dispatchMs);
            const accountById = new Map(activeAccounts.map((a) => [a.id, a]));
            const planGroupCaps = computePlanGroupCaps(
              activeAccounts,
              deps.planGroupConcurrencyCaps,
            );

            // Re-evaluate guardrails + fresh spend BEFORE dispatching every queued item.
            const guardrailsConfig = deps.getGuardrailsConfig();
            const currentSpend = deps.getCurrentSpend(dispatchMs);
            const guardrailEval = deps.evaluateGuardrails({
              trafficClass: request.trafficClass,
              nowMs: dispatchMs,
            });

            // Identify accounts currently at their per-account OR per-planGroup concurrency ceiling.
            const busyAccountIds: string[] = [];
            for (const acc of activeAccounts) {
              if (acc.activeTasks >= Math.max(1, acc.maxConcurrency)) {
                busyAccountIds.push(acc.id);
                continue;
              }
              const pg = normalizePlanGroup(acc.planGroup);
              if (pg) {
                const cap = planGroupCaps.get(pg);
                if (cap) {
                  const groupActive = cap.memberAccountIds.reduce(
                    (sum, id) => sum + Math.max(0, accountById.get(id)?.activeTasks ?? 0),
                    0,
                  );
                  if (groupActive >= cap.concurrencyCap) {
                    busyAccountIds.push(acc.id);
                  }
                }
              }
            }

            const trajectories = deps.trajectoryTracker.forecastPool(activeAccounts, dispatchMs);
            const routerOpts = {
              nowMs: dispatchMs,
              observations: deps.store.loadObservations(),
              customModelCatalog: customModels.models,
              customBenchmarkPriors: customModels.benchmarkPriors,
              trajectories,
              providerHealthMultipliers: deps.authBroker.getProviderHealthMultipliers(dispatchMs),
              quotaReservations: deps.quotaReservations,
              ...(guardrailsConfig.enabled
                ? {
                    guardrails: guardrailsConfig,
                    trafficClass: request.trafficClass,
                    currentSpend,
                  }
                : {}),
            };

            const excludeAccountIds = [
              ...new Set([...(resolved.routingRequest.excludeAccountIds ?? []), ...busyAccountIds]),
            ];

            const decision = routeTask(
              activeAccounts,
              {
                ...resolved.routingRequest,
                ...(excludeAccountIds.length > 0 ? { excludeAccountIds } : {}),
              },
              routerOpts,
            );

            if (decision.selected) {
              const selected = decision.selected;
              const account = accountById.get(selected.accountId);
              if (!account) {
                recordAndMaybeStream(
                  makeSkippedResult(itemIdx, "unroutable", "Selected account unavailable."),
                );
                break;
              }

              // SYNCHRONOUSLY reserve account slot + planGroup slot (via account.activeTasks)
              // + fractional quota reservations (including shared planGroup siblings) BEFORE awaiting.
              const poolId = normalizePoolId(selected.poolId);
              const planGroup = normalizePlanGroup(account.planGroup);
              account.activeTasks += 1;
              inFlightCount += 1;
              const reservations: QuotaReservationHandle[] = [
                deps.quotaReservations.reserveForTaskWeight(
                  account.id,
                  resolved.weight,
                  timeoutMs + 5_000,
                  dispatchMs,
                  poolId,
                ),
              ];
              if (planGroup) {
                const capEntry = planGroupCaps.get(planGroup);
                if (capEntry) {
                  for (const siblingId of capEntry.memberAccountIds) {
                    if (siblingId === account.id) continue;
                    const sibling = accountById.get(siblingId);
                    if (!sibling) continue;
                    const siblingPool = hasPoolScopedQuota(sibling) ? poolId : undefined;
                    reservations.push(
                      deps.quotaReservations.reserveForTaskWeight(
                        siblingId,
                        resolved.weight,
                        timeoutMs + 5_000,
                        dispatchMs,
                        siblingPool,
                      ),
                    );
                  }
                }
              }
              acquired = {
                account,
                modelId: selected.modelId,
                ...(poolId ? { poolId } : {}),
                ...(planGroup ? { planGroup } : {}),
                reservations,
              };
              break;
            }

            // No account selectable right now. If this batch currently has in-flight items holding
            // concurrency/planGroup slots or reservations, check whether an account WOULD be
            // eligible once those batch-held slots clear — if so, wait for the next slot release!
            if (inFlightCount > 0) {
              const hypotheticalAccounts = activeAccounts.map((a) => ({
                ...a,
                activeTasks: 0,
              }));
              const hypotheticalDecision = routeTask(
                hypotheticalAccounts,
                resolved.routingRequest,
                {
                  ...routerOpts,
                  quotaReservations: undefined,
                },
              );
              if (hypotheticalDecision.selected) {
                await waitForSlotRelease(batchAbort.signal);
                continue;
              }
            }

            // Genuinely blocked by guardrails or unroutable.
            const blockedByGuardrail =
              isDisqualifiedByGuardrails(decision.disqualified) ||
              (guardrailsConfig.enabled &&
                guardrailEval.hardBudgetExceeded &&
                (guardrailEval.policy === "block_non_free" ||
                  guardrailEval.policy === "downgrade_local"));

            if (blockedByGuardrail) {
              const breaches = Array.isArray(guardrailEval.breaches) ? guardrailEval.breaches : [];
              const actions = Array.isArray(guardrailEval.recommendedActions)
                ? guardrailEval.recommendedActions
                : [];
              const guardrailDetail =
                breaches
                  .map((b) => b.message)
                  .filter(Boolean)
                  .join("; ") ||
                actions.filter(Boolean).join("; ") ||
                decision.explanation;
              const reason = scrubBatchText(guardrailDetail, homeDir) || "Blocked by guardrails.";
              recordAndMaybeStream(makeSkippedResult(itemIdx, "skipped_guardrail", reason));
            } else {
              const reason =
                scrubBatchText(decision.explanation, homeDir) || "No eligible account available.";
              recordAndMaybeStream(makeSkippedResult(itemIdx, "unroutable", reason));
            }
            break;
          }

          if (!acquired) continue;

          // Execute the acquired item with per-item timeout + abort + guaranteed cleanup in finally.
          const { account, modelId, poolId, planGroup, reservations } = acquired;
          const itemController = new AbortController();
          let timedOut = false;

          const onBatchAbort = () => itemController.abort(batchAbort.signal.reason);
          if (batchAbort.signal.aborted) {
            itemController.abort(batchAbort.signal.reason);
          } else {
            batchAbort.signal.addEventListener("abort", onBatchAbort, { once: true });
          }

          const itemTimer = setTimeout(() => {
            timedOut = true;
            itemController.abort(new Error(`Item timed out after ${request.timeoutSec}s.`));
          }, timeoutMs);
          itemTimer.unref?.();

          const itemStartMs = nowFn();
          const itemStartPerf = performance.now();
          let queueWaitMs = 0;

          try {
            const paceStartPerf = performance.now();
            const waited = await deps.pacer.waitForSlot(account, itemController.signal);
            queueWaitMs = Math.max(waited, Math.round(performance.now() - paceStartPerf));

            if (closed || itemController.signal.aborted) {
              throw new Error(
                timedOut
                  ? `Item timed out after ${request.timeoutSec}s.`
                  : "Batch execution cancelled.",
              );
            }

            const messages: CompletionMessage[] = [];
            if (resolved.systemPrompt) {
              messages.push({ role: "system", content: resolved.systemPrompt });
            }
            messages.push({ role: "user", content: item.prompt });

            const completionReq: CompletionRequest = {
              model: modelId,
              messages,
              ...(resolved.maxTokens !== undefined ? { maxTokens: resolved.maxTokens } : {}),
            };

            const execPromise = deps.adapters.complete(
              account,
              completionReq,
              itemController.signal,
            );
            const execRes = await new Promise<Awaited<typeof execPromise>>((resolve, reject) => {
              const onAbort = () => {
                reject(
                  new Error(
                    timedOut
                      ? `Item timed out after ${request.timeoutSec}s.`
                      : "Batch execution cancelled.",
                  ),
                );
              };
              if (itemController.signal.aborted) {
                execPromise.catch(() => {});
                onAbort();
                return;
              }
              itemController.signal.addEventListener("abort", onAbort, { once: true });
              execPromise.then(
                (val) => {
                  itemController.signal.removeEventListener("abort", onAbort);
                  resolve(val);
                },
                (err) => {
                  itemController.signal.removeEventListener("abort", onAbort);
                  reject(err);
                },
              );
            });
            execPromise.catch(() => {});

            const doneMs = nowFn();
            const wallElapsed = doneMs - itemStartMs;
            const perfElapsed = performance.now() - itemStartPerf;
            const latencyMs = Math.max(0, Math.round(wallElapsed > 0 ? wallElapsed : perfElapsed));

            if (execRes.ok) {
              const boundedOut = truncateUtf8Bytes(
                execRes.response.content || "",
                MAX_BATCH_OUTPUT_BYTES,
              );
              const promptTokens = Math.max(
                0,
                Math.floor(execRes.response.usage.promptTokens || 0),
              );
              const completionTokens = Math.max(
                0,
                Math.floor(execRes.response.usage.completionTokens || 0),
              );
              const totalTokens = Math.max(
                promptTokens + completionTokens,
                Math.floor(execRes.response.usage.totalTokens || 0),
              );
              const usage = { promptTokens, completionTokens, totalTokens };
              const cost = computeBatchItemCost(account, modelId, usage, customModels.models);

              if (deps.accounts.includes(account) || deps.getAccounts().includes(account)) {
                deps.authBroker.recordSuccess(account, doneMs);
                if (execRes.response.updatedQuota) {
                  account.quota = mergeQuotaSnapshot(account.quota, execRes.response.updatedQuota);
                  deps.trajectoryTracker.recordSnapshot(
                    account.id,
                    execRes.response.updatedQuota,
                    doneMs,
                  );
                }
                deps.store.appendLedgerEntry(
                  buildSpilloverLedgerEntry({
                    account,
                    modelId,
                    taskClass: resolved.taskClass,
                    promptTokens,
                    completionTokens,
                    nowMs: doneMs,
                  }),
                );
                deps.onStateMutated?.();
              }

              recordAndMaybeStream({
                type: "item",
                index: item.index,
                id: item.id,
                status: "completed",
                taskClass: resolved.taskClass,
                weight: resolved.weight,
                accountId: account.id,
                accountLabel: account.label,
                provider: account.provider,
                modelId,
                ...(poolId ? { poolId } : {}),
                ...(planGroup ? { planGroup } : {}),
                billingKind: account.billingKind,
                latencyMs,
                queueWaitMs,
                usage,
                estimatedUsd: cost.estimatedUsd,
                estimatedAvoidedPaygUsd: cost.estimatedAvoidedPaygUsd,
                output: boundedOut.text,
                ...(boundedOut.truncated ? { outputTruncated: true } : {}),
              });
            } else {
              const isTimeoutOrAbort =
                timedOut || itemController.signal.aborted || execRes.error.aborted === true;
              if (!isTimeoutOrAbort) {
                recordFailoverWithDualPoolAwareness({
                  authBroker: deps.authBroker,
                  account,
                  error: { ...execRes.error, modelId: execRes.error.modelId ?? modelId },
                  modelId,
                  weight: resolved.weight,
                  nowMs: doneMs,
                  quotaReservations: deps.quotaReservations,
                  trajectoryTracker: deps.trajectoryTracker,
                });
                deps.onStateMutated?.();
              }

              const failStatus: BatchItemResult["status"] = timedOut
                ? "timed_out"
                : batchAbort.signal.aborted
                  ? "cancelled"
                  : "failed";
              if (request.failFast && (failStatus === "failed" || failStatus === "timed_out")) {
                failFastTripped = true;
              }
              recordAndMaybeStream({
                type: "item",
                index: item.index,
                id: item.id,
                status: failStatus,
                taskClass: resolved.taskClass,
                weight: resolved.weight,
                accountId: account.id,
                accountLabel: account.label,
                provider: account.provider,
                modelId,
                ...(poolId ? { poolId } : {}),
                ...(planGroup ? { planGroup } : {}),
                billingKind: account.billingKind,
                latencyMs,
                queueWaitMs,
                usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
                estimatedUsd: 0,
                estimatedAvoidedPaygUsd: 0,
                error: timedOut
                  ? `Item timed out after ${request.timeoutSec}s.`
                  : failStatus === "cancelled"
                    ? "Batch execution cancelled."
                    : scrubBatchText(
                        execRes.error.message || "Upstream completion failed.",
                        homeDir,
                      ) || "Upstream completion failed.",
              });
            }
          } catch (err) {
            const doneMs = nowFn();
            const wallElapsed = doneMs - itemStartMs;
            const perfElapsed = performance.now() - itemStartPerf;
            const latencyMs = Math.max(0, Math.round(wallElapsed > 0 ? wallElapsed : perfElapsed));
            const rawMsg = err instanceof Error ? err.message : String(err);

            if (!timedOut && !itemController.signal.aborted) {
              recordFailoverWithDualPoolAwareness({
                authBroker: deps.authBroker,
                account,
                error: {
                  accountId: account.id,
                  provider: account.provider,
                  modelId,
                  message: rawMsg,
                },
                modelId,
                weight: resolved.weight,
                nowMs: doneMs,
                quotaReservations: deps.quotaReservations,
                trajectoryTracker: deps.trajectoryTracker,
              });
              deps.onStateMutated?.();
            }

            const failStatus: BatchItemResult["status"] = timedOut
              ? "timed_out"
              : batchAbort.signal.aborted
                ? "cancelled"
                : "failed";
            if (request.failFast && (failStatus === "failed" || failStatus === "timed_out")) {
              failFastTripped = true;
            }
            recordAndMaybeStream({
              type: "item",
              index: item.index,
              id: item.id,
              status: failStatus,
              taskClass: resolved.taskClass,
              weight: resolved.weight,
              accountId: account.id,
              accountLabel: account.label,
              provider: account.provider,
              modelId,
              ...(poolId ? { poolId } : {}),
              ...(planGroup ? { planGroup } : {}),
              billingKind: account.billingKind,
              latencyMs,
              queueWaitMs,
              usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
              estimatedUsd: 0,
              estimatedAvoidedPaygUsd: 0,
              error: timedOut
                ? `Item timed out after ${request.timeoutSec}s.`
                : failStatus === "cancelled"
                  ? "Batch execution cancelled."
                  : scrubBatchText(rawMsg, homeDir) || "Upstream completion failed.",
            });
          } finally {
            clearTimeout(itemTimer);
            batchAbort.signal.removeEventListener("abort", onBatchAbort);
            for (const resHandle of reservations) {
              deps.quotaReservations.release(resHandle.id);
            }
            account.activeTasks = Math.max(0, account.activeTasks - 1);
            inFlightCount = Math.max(0, inFlightCount - 1);
            completionsSinceHeadroomCheck += 1;
            notifySlotReleased();
          }
        }
      };

      await Promise.all(Array.from({ length: workerCount }, () => workerLoop()));

      // Ensure every slot in results[] is populated in index order.
      for (let i = 0; i < request.items.length; i += 1) {
        if (!results[i]) {
          results[i] = projectSafeBatchItemResult(
            makeSkippedResult(i, "cancelled", "Batch execution cancelled."),
            homeDir,
          );
        }
      }

      const completedMs = nowFn();
      const summary = buildBatchRunSummary({
        batchId,
        plan: safePlan,
        results,
        dryRun: false,
        startedAtMs: startedMs,
        completedAtMs: completedMs,
        cancelled: batchAbort.signal.aborted,
        extraAdvisories,
        homeDir,
      });

      if (request.stream) {
        if (!res.writableEnded && !res.destroyed) {
          if (!streamClosed && !batchAbort.signal.aborted) {
            emitNdjson(batchAbort, summary);
          }
          try {
            res.end();
          } catch {
            streamClosed = true;
          }
        }
        return;
      }

      if (!res.headersSent && !res.writableEnded && !res.destroyed) {
        const response: BatchRunResponse = {
          schemaVersion: 1,
          batchId,
          plan: safePlan,
          results,
          summary,
        };
        helpers.sendJson(res, 200, response, SAFE_HEADERS);
      }
    })();

    activeBatchPromises.add(runPromise);
    try {
      await runPromise;
    } finally {
      activeBatchPromises.delete(runPromise);
      activeBatchControllers.delete(batchAbort);
      if (typeof res.off === "function") {
        res.off("close", onResClose);
      } else if (typeof res.removeListener === "function") {
        res.removeListener("close", onResClose);
      }
      if (typeof req.off === "function") {
        req.off("aborted", onReqAborted);
      } else if (typeof req.removeListener === "function") {
        req.removeListener("aborted", onReqAborted);
      }
    }
  };

  return {
    async handleHttpRequest(
      req: IncomingMessage,
      res: ServerResponse,
      url: URL,
      helpers: BatchHttpHelpers,
    ): Promise<boolean> {
      const pathname = url.pathname;
      if (pathname !== BATCH_BASE_PATH && !pathname.startsWith(`${BATCH_BASE_PATH}/`)) {
        return false;
      }

      // Intercept ALL subpaths under /api/batch so unknown subpaths NEVER fall through to unscrubbed 404.
      if (pathname !== BATCH_PLAN_PATH && pathname !== BATCH_RUN_PATH) {
        helpers.sendJson(res, 404, { error: "Batch endpoint not found." }, SAFE_HEADERS);
        return true;
      }

      const method = (req.method ?? "GET").toUpperCase();
      if (method !== "POST") {
        sendMethodNotAllowed(res, helpers, homeDir);
        return true;
      }

      // POST /api/batch/run: enforce fail-closed admin authorization BEFORE query/body parsing!
      // Non-admin callers use POST /api/batch/plan for dry-run planning.
      if (pathname === BATCH_RUN_PATH) {
        try {
          helpers.assertAdminAuthorized(req);
        } catch (err) {
          const status =
            typeof (err as { statusCode?: unknown })?.statusCode === "number"
              ? (err as { statusCode: number }).statusCode
              : 403;
          const msg =
            status < 500
              ? safeScrubError(err, homeDir, "Admin authorization required.")
              : "Internal server error.";
          helpers.sendJson(res, status, { error: msg }, SAFE_HEADERS);
          return true;
        }
      }

      const qp = validateEmptyBatchQueryParams(url, req.url, homeDir);
      if (!qp.ok) {
        helpers.sendJson(
          res,
          400,
          { error: scrubBatchText(qp.error, homeDir) || "Invalid query parameters." },
          SAFE_HEADERS,
        );
        return true;
      }

      if (closed) {
        helpers.sendJson(res, 503, { error: "Batch service is shutting down." }, SAFE_HEADERS);
        return true;
      }

      const parsedRequest = await readAndValidateBody(req, res, helpers);
      if (!parsedRequest) {
        return true;
      }

      if (pathname === BATCH_PLAN_PATH) {
        try {
          const plan = buildPlan(parsedRequest, nowFn());
          helpers.sendJson(res, 200, plan, SAFE_HEADERS);
        } catch (err) {
          if (err instanceof BatchValidationError) {
            helpers.sendJson(
              res,
              400,
              { error: safeScrubError(err, homeDir, "Invalid batch plan request.") },
              SAFE_HEADERS,
            );
            return true;
          }
          helpers.sendJson(res, 500, { error: "Internal server error." }, SAFE_HEADERS);
        }
        return true;
      }

      // POST /api/batch/run
      try {
        await executeBatchRun(req, res, parsedRequest, helpers);
      } catch (err) {
        if (!res.headersSent && !res.writableEnded && !res.destroyed) {
          if (err instanceof BatchValidationError) {
            helpers.sendJson(
              res,
              400,
              { error: safeScrubError(err, homeDir, "Invalid batch run request.") },
              SAFE_HEADERS,
            );
          } else {
            helpers.sendJson(res, 500, { error: "Internal server error." }, SAFE_HEADERS);
          }
        } else if (!res.writableEnded && !res.destroyed) {
          res.end();
        }
      }
      return true;
    },

    async close(): Promise<void> {
      if (closePromise) return closePromise;
      closed = true;
      for (const controller of activeBatchControllers) {
        controller.abort(new Error("Batch service shutting down."));
      }
      closePromise = (async () => {
        while (activeBatchPromises.size > 0) {
          await Promise.allSettled([...activeBatchPromises]);
        }
      })();
      return closePromise;
    },
  };
}
