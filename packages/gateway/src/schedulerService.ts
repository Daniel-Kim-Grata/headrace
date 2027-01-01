import type { IncomingMessage, ServerResponse } from "node:http";
import os from "node:os";
import {
  type AuditEntry,
  type GuardrailEvaluationResult,
  type HeadraceStore,
  type ScheduleAdmissionResult,
  ScheduleConflictError,
  type ScheduleHeadroomSignal,
  ScheduleNotFoundError,
  type ScheduleRunEntry,
  ScheduleValidationError,
  type ScheduledTaskRecord,
  type TrafficClass,
  assertSafeScheduleId,
  createSchedule,
  deleteSchedule,
  evaluateScheduleAdmission,
  getSchedule,
  isScheduleDue,
  listSchedules,
  projectSafeScheduleRecord,
  recordScheduleRun,
  scrubSchedulerText,
  updateSchedule,
  upsertSchedule,
} from "@headrace/core";

export const MIN_SCHEDULER_TICK_MS = 50;
export const MAX_SCHEDULER_TICK_MS = 3_600_000;
export const DEFAULT_SCHEDULER_TICK_MS = 60_000;

export class SchedulerClosedError extends Error {
  constructor(message = "Scheduler service is closed.") {
    super(message);
    this.name = "SchedulerClosedError";
  }
}

export interface SchedulerServiceDeps {
  store: HeadraceStore;
  homeDir?: string;
  nowMs?: () => number;
  schedulerTickMs?: number;
  autoSyncIntervalMs?: number;
  getHostHeadroom?: (nowMs: number) => ScheduleHeadroomSignal | Promise<ScheduleHeadroomSignal>;
  evaluateGuardrails?: (opts: {
    trafficClass: TrafficClass;
    nowMs: number;
  }) => GuardrailEvaluationResult | Promise<GuardrailEvaluationResult>;
  evaluateAlerts?: (nowMs: number) => unknown;
  runAutopilotTick?: (nowMs: number) => unknown;
  collectDiagnosticSnapshot?: (nowMs: number) => unknown;
  runRecipe?: (params: {
    recipeId: string;
    goal?: string;
    dryRun: boolean;
    nowMs: number;
  }) => unknown;
  appendSchedulerAudit?: (entry: AuditEntry) => void | Promise<void>;
}

export interface SchedulerHttpHelpers {
  sendJson: (
    res: ServerResponse,
    statusCode: number,
    body: unknown,
    extraHeaders?: Record<string, string>,
  ) => void;
  readJsonBody: (req: IncomingMessage) => Promise<Record<string, unknown>>;
  assertAdminAuthorized: (req: IncomingMessage) => void;
}

export interface ScheduleRunOutcome {
  schedule: ScheduledTaskRecord;
  run: ScheduleRunEntry;
  admission: ScheduleAdmissionResult;
  dryRun: boolean;
}

export interface SchedulerService {
  readonly tickMs: number;
  start(): void;
  isRunning(id?: string): boolean;
  tickNow(nowMs?: number): Promise<ScheduleRunOutcome[]>;
  runScheduleNow(
    id: string,
    opts?: { dryRun?: boolean; nowMs?: number },
  ): Promise<ScheduleRunOutcome>;
  close(): Promise<void>;
  handleHttpRequest(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    helpers: SchedulerHttpHelpers,
  ): Promise<boolean>;
}

const SCHEDULES_BASE_PATH = "/api/schedules";
const SAFE_RESPONSE_HEADERS: Record<string, string> = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
};

const FORBIDDEN_PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const FORBIDDEN_EXEC_AND_PATH_KEYS = new Set([
  "command",
  "shell",
  "script",
  "exec",
  "args",
  "env",
  "cwd",
  "repodir",
  "workspacepath",
  "path",
  "home",
  "homedir",
  "configdir",
  "headracehome",
  "hook",
  "hooks",
]);
const ALLOWED_RUN_BODY_KEYS = new Set(["dryRun"]);
const SAFE_KEY_DISPLAY_REGEX = /^[a-zA-Z0-9_.-]{1,40}$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function formatSafeKeyLabel(rawKey: string, homeDir?: string): string {
  if (!SAFE_KEY_DISPLAY_REGEX.test(rawKey)) {
    return "supplied";
  }
  if (scrubSchedulerText(rawKey, homeDir) !== rawKey) {
    return "supplied";
  }
  return `'${rawKey}'`;
}

/**
 * Resolves the background scheduler tick interval in ms:
 * - explicit `0` (or negative) disables the timer (`0`)
 * - explicit `> 0` is clamped to `50..3_600_000`
 * - `autoSyncIntervalMs === 0` disables (`0`)
 * - `process.env.VITEST === "true"` disables (`0`)
 * - otherwise defaults to `60_000` ms
 */
export function resolveSchedulerTickMs(
  schedulerTickMs?: number,
  autoSyncIntervalMs?: number,
): number {
  if (typeof schedulerTickMs === "number" && Number.isFinite(schedulerTickMs)) {
    if (schedulerTickMs <= 0) return 0;
    return Math.min(
      MAX_SCHEDULER_TICK_MS,
      Math.max(MIN_SCHEDULER_TICK_MS, Math.floor(schedulerTickMs)),
    );
  }
  if (autoSyncIntervalMs === 0) return 0;
  if (process.env.VITEST === "true") return 0;
  return DEFAULT_SCHEDULER_TICK_MS;
}

/**
 * Strictly validates both `url.search` and `req.url` against an empty query allowlist.
 * Rejects bare `?`, empty segments, malformed `%`, duplicate/case-variant keys, prototype keys,
 * host-path keys, and all unknown query parameters with `400`.
 */
function validateEmptyQueryParams(
  url: URL,
  rawReqUrl?: string,
  homeDir?: string,
): { ok: true } | { ok: false; error: string } {
  if (!url.search) {
    if (typeof rawReqUrl === "string" && rawReqUrl.includes("?")) {
      return { ok: false, error: "Empty query string is not allowed on this endpoint." };
    }
    if (url.searchParams.size > 0) {
      return { ok: false, error: "Query parameters are not allowed on this endpoint." };
    }
    return { ok: true };
  }

  const rawQuery = url.search.slice(1);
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

    let decodedKey: string;
    try {
      decodedKey = decodeURIComponent(rawKey.replace(/\+/g, " "));
      decodeURIComponent(rawVal.replace(/\+/g, " "));
    } catch {
      return { ok: false, error: "Malformed percent-encoding in query string." };
    }

    const trimmed = decodedKey.trim();
    const lower = trimmed.toLowerCase();
    if (!trimmed) {
      return { ok: false, error: "Empty query parameter key is not allowed." };
    }
    if (FORBIDDEN_PROTO_KEYS.has(decodedKey) || FORBIDDEN_PROTO_KEYS.has(lower)) {
      return {
        ok: false,
        error: `Forbidden prototype query parameter ${formatSafeKeyLabel(decodedKey, homeDir)}.`,
      };
    }
    if (FORBIDDEN_EXEC_AND_PATH_KEYS.has(lower)) {
      return {
        ok: false,
        error: `Forbidden query parameter ${formatSafeKeyLabel(decodedKey, homeDir)} is not allowed.`,
      };
    }
    if (seenLowerKeys.has(lower)) {
      return {
        ok: false,
        error: `Duplicate query parameter ${formatSafeKeyLabel(decodedKey, homeDir)} is not allowed.`,
      };
    }
    seenLowerKeys.add(lower);
    if (firstUnknownKey === null) {
      firstUnknownKey = decodedKey;
    }
  }

  return {
    ok: false,
    error:
      firstUnknownKey !== null
        ? `Unknown query parameter ${formatSafeKeyLabel(firstUnknownKey, homeDir)} is not allowed on this endpoint.`
        : "Query parameters are not allowed on this endpoint.",
  };
}

function decodeScheduleIdSegment(rawSegment: string, homeDir?: string): string {
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawSegment);
  } catch {
    throw new ScheduleValidationError("Malformed URL-encoded schedule ID.");
  }
  return assertSafeScheduleId(decoded, homeDir);
}

function copyWithInjectedId(
  rawBody: Record<string, unknown>,
  safeId: string,
): Record<string, unknown> {
  const merged: Record<string, unknown> = Object.create(null);
  for (const key of Object.getOwnPropertyNames(rawBody)) {
    const val = rawBody[key];
    if ((key === "description" || key === "goal") && val === null) {
      continue;
    }
    Object.defineProperty(merged, key, {
      value: val,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  Object.defineProperty(merged, "id", {
    value: safeId,
    enumerable: true,
    writable: true,
    configurable: true,
  });
  return merged;
}

function parseRunBody(raw: unknown, homeDir?: string): { dryRun: boolean } {
  if (!isPlainObject(raw)) {
    throw new ScheduleValidationError("Request body must be a plain JSON object.");
  }
  for (const key of Object.getOwnPropertyNames(raw)) {
    const lower = key.trim().toLowerCase();
    if (FORBIDDEN_PROTO_KEYS.has(key) || FORBIDDEN_PROTO_KEYS.has(lower)) {
      throw new ScheduleValidationError(
        `Forbidden prototype key ${formatSafeKeyLabel(key, homeDir)} in POST /api/schedules/:id/run body.`,
      );
    }
    if (FORBIDDEN_EXEC_AND_PATH_KEYS.has(lower)) {
      throw new ScheduleValidationError(
        `Forbidden key ${formatSafeKeyLabel(key, homeDir)} in POST /api/schedules/:id/run body.`,
      );
    }
    if (!ALLOWED_RUN_BODY_KEYS.has(key)) {
      throw new ScheduleValidationError(
        `Unknown field ${formatSafeKeyLabel(key, homeDir)} in POST /api/schedules/:id/run body. Allowed fields: dryRun.`,
      );
    }
  }
  if (raw.dryRun !== undefined && typeof raw.dryRun !== "boolean") {
    throw new ScheduleValidationError("Field 'dryRun' must be a boolean.");
  }
  return { dryRun: raw.dryRun === true };
}

function summarizeHandlerOutcome(
  schedule: ScheduledTaskRecord,
  result: unknown,
  homeDir: string,
): string {
  if (result && typeof result === "object" && !Array.isArray(result)) {
    const rec = result as Record<string, unknown>;
    if (typeof rec.summary === "string" && rec.summary.trim()) {
      return scrubSchedulerText(rec.summary, homeDir);
    }
    if (schedule.kind === "alerts_evaluate") {
      if (typeof rec.activeCount === "number") {
        return `Alerts evaluated (${rec.activeCount} active).`;
      }
      if (Array.isArray(rec.transitions)) {
        return `Alerts evaluated (${rec.transitions.length} transition(s)).`;
      }
    }
    if (schedule.kind === "autopilot_tick" && typeof rec.calibrationOutcome === "string") {
      return scrubSchedulerText(`Autopilot tick completed (${rec.calibrationOutcome}).`, homeDir);
    }
    if (schedule.kind === "diagnostic_snapshot" && typeof rec.overallStatus === "string") {
      return scrubSchedulerText(
        `Diagnostic snapshot collected (status: ${rec.overallStatus}).`,
        homeDir,
      );
    }
    if (schedule.kind === "recipe_dry_run" || schedule.kind === "recipe_live") {
      const bodyRec =
        rec.body && typeof rec.body === "object" && !Array.isArray(rec.body)
          ? (rec.body as Record<string, unknown>)
          : undefined;
      const swarmId =
        typeof rec.swarmId === "string"
          ? rec.swarmId
          : typeof bodyRec?.swarmId === "string"
            ? bodyRec.swarmId
            : undefined;
      const modeLabel = schedule.kind === "recipe_live" ? "live" : "dry-run";
      if (swarmId) {
        return scrubSchedulerText(
          `Recipe '${schedule.recipeId ?? "unknown"}' ${modeLabel} completed (${swarmId}).`,
          homeDir,
        );
      }
      return scrubSchedulerText(
        `Recipe '${schedule.recipeId ?? "unknown"}' ${modeLabel} completed.`,
        homeDir,
      );
    }
  }
  return `Scheduled task '${schedule.kind}' completed.`;
}

function sendMethodNotAllowed(
  res: ServerResponse,
  helpers: SchedulerHttpHelpers,
  method: string,
  routeLabel: string,
  allowed: string,
): void {
  if (typeof res.setHeader === "function") {
    res.setHeader("Allow", allowed);
  }
  helpers.sendJson(
    res,
    405,
    { error: `Method '${method}' not allowed for ${routeLabel}. Use ${allowed}.` },
    { ...SAFE_RESPONSE_HEADERS, allow: allowed },
  );
}

/**
 * Headroom- & Guardrail-Aware Gateway Scheduler Service:
 * - Test-safe `.unref()`ed non-overlapping `setTimeout` chain (`VITEST=true` -> disabled by default)
 * - Strict single-flight concurrency per schedule (`409` on concurrent run or delete while running)
 * - Admin-gated mutating HTTP routes with pre-parse `403`, strict empty query allowlists (`400`),
 *   `405` + `Allow`, and `Cache-Control: no-store` / `X-Content-Type-Options: nosniff` on every response
 */
export function createSchedulerService(deps: SchedulerServiceDeps): SchedulerService {
  const nowFn = deps.nowMs ?? (() => Date.now());
  const homeDir = deps.homeDir ?? deps.store.homeDir ?? os.homedir();
  const tickMs = resolveSchedulerTickMs(deps.schedulerTickMs, deps.autoSyncIntervalMs);

  let timer: ReturnType<typeof setTimeout> | null = null;
  let closed = false;
  let closePromise: Promise<void> | null = null;
  let tickInFlight: Promise<ScheduleRunOutcome[]> | null = null;
  const inFlightBySchedule = new Map<string, Promise<ScheduleRunOutcome>>();
  const inFlightMutations = new Set<Promise<unknown>>();
  const deletingScheduleIds = new Set<string>();

  const safeHttpError = (err: unknown, fallback = "Invalid request."): string =>
    scrubSchedulerText(err instanceof Error ? err.message : String(err), homeDir) || fallback;

  const trackMutation = <T>(fn: () => Promise<T>): Promise<T> => {
    const tracked: Promise<T> = (async () => fn())().finally(() => {
      inFlightMutations.delete(tracked);
    });
    inFlightMutations.add(tracked);
    return tracked;
  };

  const appendAudit = async (entry: AuditEntry): Promise<void> => {
    try {
      if (deps.appendSchedulerAudit) {
        await deps.appendSchedulerAudit(entry);
      } else {
        deps.store.appendAudit(entry);
      }
    } catch {
      // Never fail a completed schedule run due to best-effort audit write failure.
    }
  };

  const evaluateAdmissionForSchedule = async (
    schedule: ScheduledTaskRecord,
    atMs: number,
  ): Promise<ScheduleAdmissionResult> => {
    let headroom: ScheduleHeadroomSignal | undefined;
    if (deps.getHostHeadroom) {
      try {
        headroom = await deps.getHostHeadroom(atMs);
      } catch {
        headroom = { admitted: false, reasons: ["Host headroom probe failed."] };
      }
    }

    let guardrails: GuardrailEvaluationResult | undefined;
    if (schedule.kind === "recipe_live" && deps.evaluateGuardrails) {
      try {
        guardrails = await deps.evaluateGuardrails({ trafficClass: "swarm", nowMs: atMs });
      } catch {
        return {
          admitted: false,
          status: "skipped_guardrail",
          reason: "Guardrails evaluation failed; blocking live recipe execution.",
        };
      }
    }

    return evaluateScheduleAdmission(schedule, headroom, guardrails, homeDir);
  };

  const dispatchTaskHandler = async (
    schedule: ScheduledTaskRecord,
    atMs: number,
  ): Promise<unknown> => {
    switch (schedule.kind) {
      case "alerts_evaluate":
        if (!deps.evaluateAlerts) {
          throw new Error("Scheduler handler 'evaluateAlerts' is not configured.");
        }
        return deps.evaluateAlerts(atMs);
      case "autopilot_tick":
        if (!deps.runAutopilotTick) {
          throw new Error("Scheduler handler 'runAutopilotTick' is not configured.");
        }
        return deps.runAutopilotTick(atMs);
      case "diagnostic_snapshot":
        if (!deps.collectDiagnosticSnapshot) {
          throw new Error("Scheduler handler 'collectDiagnosticSnapshot' is not configured.");
        }
        return deps.collectDiagnosticSnapshot(atMs);
      case "recipe_dry_run":
        if (!deps.runRecipe) {
          throw new Error("Scheduler handler 'runRecipe' is not configured.");
        }
        if (!schedule.recipeId) {
          throw new ScheduleValidationError("Schedule is missing required 'recipeId'.");
        }
        return deps.runRecipe({
          recipeId: schedule.recipeId,
          ...(schedule.goal !== undefined ? { goal: schedule.goal } : {}),
          dryRun: true,
          nowMs: atMs,
        });
      case "recipe_live":
        if (!deps.runRecipe) {
          throw new Error("Scheduler handler 'runRecipe' is not configured.");
        }
        if (!schedule.recipeId) {
          throw new ScheduleValidationError("Schedule is missing required 'recipeId'.");
        }
        return deps.runRecipe({
          recipeId: schedule.recipeId,
          ...(schedule.goal !== undefined ? { goal: schedule.goal } : {}),
          dryRun: false,
          nowMs: atMs,
        });
    }
  };

  const launchScheduleExecution = (
    schedule: ScheduledTaskRecord,
    opts: { dryRun: boolean; nowMs: number },
  ): Promise<ScheduleRunOutcome> => {
    const safeId = schedule.id;
    const startMs = opts.nowMs;

    const promise: Promise<ScheduleRunOutcome> = (async () => {
      const admission = await evaluateAdmissionForSchedule(schedule, startMs);

      // Dry-run: evaluate admission and simulate WITHOUT invoking live handlers or mutating disk.
      if (opts.dryRun) {
        if (!admission.admitted) {
          const endMs = nowFn();
          const durationMs = Math.max(0, Math.floor(endMs - startMs));
          const run: ScheduleRunEntry = {
            runAt: new Date(startMs).toISOString(),
            status: admission.status ?? "skipped_headroom",
            durationMs,
            summary: scrubSchedulerText(
              `Dry-run skipped (${admission.status ?? "skipped_headroom"}): ${admission.reason ?? "admission denied"}`,
              homeDir,
            ),
            ...(admission.reason
              ? { skipReason: scrubSchedulerText(admission.reason, homeDir) }
              : {}),
          };
          return {
            schedule: projectSafeScheduleRecord(schedule, homeDir),
            run,
            admission,
            dryRun: true,
          };
        }

        const isRecipeKind = schedule.kind === "recipe_dry_run" || schedule.kind === "recipe_live";
        if (isRecipeKind && deps.runRecipe) {
          try {
            if (!schedule.recipeId) {
              throw new ScheduleValidationError("Schedule is missing required 'recipeId'.");
            }
            const dryResult = await deps.runRecipe({
              recipeId: schedule.recipeId,
              ...(schedule.goal !== undefined ? { goal: schedule.goal } : {}),
              dryRun: true,
              nowMs: startMs,
            });
            if (
              dryResult &&
              typeof dryResult === "object" &&
              !Array.isArray(dryResult) &&
              typeof (dryResult as { statusCode?: unknown }).statusCode === "number" &&
              (dryResult as { statusCode: number }).statusCode >= 400
            ) {
              const errBody = (dryResult as { body?: unknown }).body;
              const bodyErr =
                errBody &&
                typeof errBody === "object" &&
                typeof (errBody as { error?: unknown }).error === "string"
                  ? (errBody as { error: string }).error
                  : `Recipe dry-run returned status ${(dryResult as { statusCode: number }).statusCode}.`;
              throw new Error(bodyErr);
            }
            const endMs = nowFn();
            const durationMs = Math.max(0, Math.floor(endMs - startMs));
            const run: ScheduleRunEntry = {
              runAt: new Date(startMs).toISOString(),
              status: "ok",
              durationMs,
              summary: summarizeHandlerOutcome(
                { ...schedule, kind: "recipe_dry_run" },
                dryResult,
                homeDir,
              ),
            };
            return {
              schedule: projectSafeScheduleRecord(schedule, homeDir),
              run,
              admission,
              dryRun: true,
            };
          } catch (err) {
            const endMs = nowFn();
            const durationMs = Math.max(0, Math.floor(endMs - startMs));
            const errMsg = scrubSchedulerText(
              err instanceof Error ? err.message : String(err),
              homeDir,
            );
            const run: ScheduleRunEntry = {
              runAt: new Date(startMs).toISOString(),
              status: "error",
              durationMs,
              summary: scrubSchedulerText(
                `Dry-run failed for '${schedule.kind}': ${errMsg || "unknown error"}`,
                homeDir,
              ),
              error: errMsg || "unknown error",
            };
            return {
              schedule: projectSafeScheduleRecord(schedule, homeDir),
              run,
              admission,
              dryRun: true,
            };
          }
        }

        const endMs = nowFn();
        const durationMs = Math.max(0, Math.floor(endMs - startMs));
        const run: ScheduleRunEntry = {
          runAt: new Date(startMs).toISOString(),
          status: "ok",
          durationMs,
          summary: scrubSchedulerText(
            `Dry-run admitted: would execute '${schedule.kind}'${schedule.recipeId ? ` (recipe '${schedule.recipeId}')` : ""}.`,
            homeDir,
          ),
        };
        return {
          schedule: projectSafeScheduleRecord(schedule, homeDir),
          run,
          admission,
          dryRun: true,
        };
      }

      let runEntry: ScheduleRunEntry;
      if (!admission.admitted) {
        const endMs = nowFn();
        const status = admission.status ?? "skipped_headroom";
        const reason = scrubSchedulerText(admission.reason ?? "Admission denied.", homeDir);
        runEntry = {
          runAt: new Date(startMs).toISOString(),
          status,
          durationMs: Math.max(0, Math.floor(endMs - startMs)),
          summary: scrubSchedulerText(`Skipped (${status}): ${reason}`, homeDir),
          skipReason: reason,
        };
      } else {
        try {
          const result = await dispatchTaskHandler(schedule, startMs);
          const endMs = nowFn();
          runEntry = {
            runAt: new Date(startMs).toISOString(),
            status: "ok",
            durationMs: Math.max(0, Math.floor(endMs - startMs)),
            summary: summarizeHandlerOutcome(schedule, result, homeDir),
          };
        } catch (err) {
          const endMs = nowFn();
          const errMsg = scrubSchedulerText(
            err instanceof Error ? err.message : String(err),
            homeDir,
          );
          runEntry = {
            runAt: new Date(startMs).toISOString(),
            status: "error",
            durationMs: Math.max(0, Math.floor(endMs - startMs)),
            summary: scrubSchedulerText(
              `Scheduled task '${schedule.kind}' failed: ${errMsg || "unknown error"}`,
              homeDir,
            ),
            error: errMsg || "unknown error",
          };
        }
      }

      const persistedEndMs = nowFn();
      let updatedSchedule = projectSafeScheduleRecord(schedule, homeDir);
      try {
        updatedSchedule = await recordScheduleRun(deps.store, safeId, runEntry, {
          nowMs: persistedEndMs,
          homeDir,
        });
      } catch (err) {
        if (!(err instanceof ScheduleNotFoundError)) {
          throw err;
        }
      }

      await appendAudit({
        timestamp: runEntry.runAt,
        kind: "scheduler",
        summary: scrubSchedulerText(
          `Schedule '${safeId}' (${schedule.kind}): ${runEntry.status}`,
          homeDir,
        ),
        payload: {
          scheduleId: safeId,
          taskKind: schedule.kind,
          status: runEntry.status,
          durationMs: runEntry.durationMs,
          ...(runEntry.skipReason ? { skipReason: runEntry.skipReason } : {}),
          ...(runEntry.error ? { error: runEntry.error } : {}),
        },
      });

      return {
        schedule: updatedSchedule,
        run: runEntry,
        admission,
        dryRun: false,
      };
    })().finally(() => {
      if (inFlightBySchedule.get(safeId) === promise) {
        inFlightBySchedule.delete(safeId);
      }
    });

    inFlightBySchedule.set(safeId, promise);
    return promise;
  };

  const scheduleNextTick = (): void => {
    if (closed || tickMs <= 0 || timer !== null) return;
    timer = setTimeout(() => {
      timer = null;
      if (closed) return;
      void service
        .tickNow()
        .catch(() => {})
        .finally(() => {
          if (!closed) {
            scheduleNextTick();
          }
        });
    }, tickMs);
    if (typeof timer.unref === "function") {
      timer.unref();
    }
  };

  const service: SchedulerService = {
    tickMs,

    start(): void {
      if (closed || tickMs <= 0 || timer !== null) return;
      scheduleNextTick();
    },

    isRunning(id?: string): boolean {
      if (id !== undefined) {
        return inFlightBySchedule.has(id);
      }
      return tickInFlight !== null || inFlightBySchedule.size > 0;
    },

    async tickNow(overrideNowMs?: number): Promise<ScheduleRunOutcome[]> {
      if (closed) return [];
      if (tickInFlight !== null) {
        return tickInFlight;
      }

      const tickPromise = (async (): Promise<ScheduleRunOutcome[]> => {
        const tickAtMs =
          typeof overrideNowMs === "number" && Number.isFinite(overrideNowMs)
            ? overrideNowMs
            : nowFn();
        const schedules = listSchedules(deps.store, homeDir);
        const outcomes: ScheduleRunOutcome[] = [];

        for (const schedule of schedules) {
          if (closed) break;
          if (!isScheduleDue(schedule, tickAtMs)) continue;
          if (inFlightBySchedule.has(schedule.id) || deletingScheduleIds.has(schedule.id)) {
            continue;
          }
          try {
            const outcome = await launchScheduleExecution(schedule, {
              dryRun: false,
              nowMs: tickAtMs,
            });
            outcomes.push(outcome);
          } catch {
            // Isolate unexpected persistence failures so other due schedules still run.
          }
        }
        return outcomes;
      })().finally(() => {
        if (tickInFlight === tickPromise) {
          tickInFlight = null;
        }
      });

      tickInFlight = tickPromise;
      return tickPromise;
    },

    async runScheduleNow(
      id: string,
      opts?: { dryRun?: boolean; nowMs?: number },
    ): Promise<ScheduleRunOutcome> {
      if (closed) {
        throw new SchedulerClosedError();
      }
      const safeId = assertSafeScheduleId(id, homeDir);
      if (deletingScheduleIds.has(safeId)) {
        throw new ScheduleConflictError(`Schedule '${safeId}' is currently being deleted.`);
      }
      if (inFlightBySchedule.has(safeId)) {
        throw new ScheduleConflictError(`Schedule '${safeId}' is already running.`);
      }
      const schedule = getSchedule(deps.store, safeId, homeDir);
      if (!schedule) {
        throw new ScheduleNotFoundError(`Schedule '${safeId}' not found.`);
      }
      const runAtMs =
        typeof opts?.nowMs === "number" && Number.isFinite(opts.nowMs) ? opts.nowMs : nowFn();
      return launchScheduleExecution(schedule, {
        dryRun: opts?.dryRun === true,
        nowMs: runAtMs,
      });
    },

    async close(): Promise<void> {
      if (closePromise) return closePromise;
      closed = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      closePromise = (async () => {
        while (tickInFlight !== null || inFlightBySchedule.size > 0 || inFlightMutations.size > 0) {
          const pending: Promise<unknown>[] = [];
          if (tickInFlight !== null) pending.push(tickInFlight);
          for (const p of inFlightBySchedule.values()) {
            pending.push(p);
          }
          for (const p of inFlightMutations) {
            pending.push(p);
          }
          if (pending.length === 0) break;
          await Promise.allSettled(pending);
        }
      })();
      return closePromise;
    },

    async handleHttpRequest(
      req: IncomingMessage,
      res: ServerResponse,
      url: URL,
      helpers: SchedulerHttpHelpers,
    ): Promise<boolean> {
      const pathname = url.pathname;
      if (pathname !== SCHEDULES_BASE_PATH && !pathname.startsWith(`${SCHEDULES_BASE_PATH}/`)) {
        return false;
      }

      const method = (req.method ?? "GET").toUpperCase();

      // Collection route: GET /api/schedules, POST /api/schedules
      if (pathname === SCHEDULES_BASE_PATH) {
        if (method !== "GET" && method !== "POST") {
          sendMethodNotAllowed(res, helpers, method, SCHEDULES_BASE_PATH, "GET, POST");
          return true;
        }

        if (method === "GET") {
          const qp = validateEmptyQueryParams(url, req.url, homeDir);
          if (!qp.ok) {
            helpers.sendJson(
              res,
              400,
              { error: scrubSchedulerText(qp.error, homeDir) },
              SAFE_RESPONSE_HEADERS,
            );
            return true;
          }
          const schedules = listSchedules(deps.store, homeDir);
          const enabledCount = schedules.filter((s) => s.enabled).length;
          helpers.sendJson(
            res,
            200,
            {
              schedules,
              totalCount: schedules.length,
              enabledCount,
              tickMs,
            },
            SAFE_RESPONSE_HEADERS,
          );
          return true;
        }

        // POST /api/schedules: fail-closed admin check BEFORE query/body parsing.
        helpers.assertAdminAuthorized(req);

        const qp = validateEmptyQueryParams(url, req.url, homeDir);
        if (!qp.ok) {
          helpers.sendJson(
            res,
            400,
            { error: scrubSchedulerText(qp.error, homeDir) },
            SAFE_RESPONSE_HEADERS,
          );
          return true;
        }
        if (closed) {
          helpers.sendJson(
            res,
            503,
            { error: "Scheduler service is closed." },
            SAFE_RESPONSE_HEADERS,
          );
          return true;
        }

        let rawBody: Record<string, unknown>;
        try {
          rawBody = await helpers.readJsonBody(req);
        } catch (err) {
          const status =
            typeof (err as { statusCode?: unknown })?.statusCode === "number"
              ? (err as { statusCode: number }).statusCode
              : 400;
          const msg =
            status < 500 ? safeHttpError(err, "Invalid JSON body.") : "Internal server error.";
          helpers.sendJson(res, status, { error: msg }, SAFE_RESPONSE_HEADERS);
          return true;
        }
        if (closed) {
          helpers.sendJson(
            res,
            503,
            { error: "Scheduler service is closed." },
            SAFE_RESPONSE_HEADERS,
          );
          return true;
        }
        try {
          const schedule = await trackMutation(() =>
            createSchedule(deps.store, rawBody, {
              nowMs: nowFn(),
              homeDir,
            }),
          );
          helpers.sendJson(res, 201, { schedule }, SAFE_RESPONSE_HEADERS);
        } catch (err) {
          if (err instanceof ScheduleConflictError) {
            helpers.sendJson(res, 409, { error: safeHttpError(err) }, SAFE_RESPONSE_HEADERS);
            return true;
          }
          if (err instanceof ScheduleValidationError) {
            helpers.sendJson(res, 400, { error: safeHttpError(err) }, SAFE_RESPONSE_HEADERS);
            return true;
          }
          throw err;
        }
        return true;
      }

      const tail = pathname.slice(`${SCHEDULES_BASE_PATH}/`.length);
      const segments = tail.split("/");

      // Single schedule route: /api/schedules/:id
      if (segments.length === 1 && segments[0]) {
        if (method !== "GET" && method !== "PUT" && method !== "DELETE") {
          sendMethodNotAllowed(res, helpers, method, "/api/schedules/:id", "GET, PUT, DELETE");
          return true;
        }

        if (method === "GET") {
          const qp = validateEmptyQueryParams(url, req.url, homeDir);
          if (!qp.ok) {
            helpers.sendJson(
              res,
              400,
              { error: scrubSchedulerText(qp.error, homeDir) },
              SAFE_RESPONSE_HEADERS,
            );
            return true;
          }
          let safeId: string;
          try {
            safeId = decodeScheduleIdSegment(segments[0], homeDir);
          } catch (err) {
            helpers.sendJson(
              res,
              400,
              { error: safeHttpError(err, "Invalid schedule ID.") },
              SAFE_RESPONSE_HEADERS,
            );
            return true;
          }
          const schedule = getSchedule(deps.store, safeId, homeDir);
          if (!schedule) {
            helpers.sendJson(
              res,
              404,
              { error: `Schedule '${safeId}' not found.` },
              SAFE_RESPONSE_HEADERS,
            );
            return true;
          }
          helpers.sendJson(
            res,
            200,
            { schedule, running: inFlightBySchedule.has(safeId) },
            SAFE_RESPONSE_HEADERS,
          );
          return true;
        }

        // PUT / DELETE: fail-closed admin check BEFORE query/path/body parsing.
        helpers.assertAdminAuthorized(req);

        const qp = validateEmptyQueryParams(url, req.url, homeDir);
        if (!qp.ok) {
          helpers.sendJson(
            res,
            400,
            { error: scrubSchedulerText(qp.error, homeDir) },
            SAFE_RESPONSE_HEADERS,
          );
          return true;
        }
        let safeId: string;
        try {
          safeId = decodeScheduleIdSegment(segments[0], homeDir);
        } catch (err) {
          helpers.sendJson(
            res,
            400,
            { error: safeHttpError(err, "Invalid schedule ID.") },
            SAFE_RESPONSE_HEADERS,
          );
          return true;
        }
        if (closed) {
          helpers.sendJson(
            res,
            503,
            { error: "Scheduler service is closed." },
            SAFE_RESPONSE_HEADERS,
          );
          return true;
        }

        if (method === "DELETE") {
          if (inFlightBySchedule.has(safeId)) {
            helpers.sendJson(
              res,
              409,
              { error: `Schedule '${safeId}' is currently running and cannot be deleted.` },
              SAFE_RESPONSE_HEADERS,
            );
            return true;
          }
          if (deletingScheduleIds.has(safeId)) {
            helpers.sendJson(
              res,
              409,
              { error: `Schedule '${safeId}' is already being deleted.` },
              SAFE_RESPONSE_HEADERS,
            );
            return true;
          }
          deletingScheduleIds.add(safeId);
          const result = await trackMutation(async () => {
            try {
              return await deleteSchedule(deps.store, safeId, { nowMs: nowFn(), homeDir });
            } finally {
              deletingScheduleIds.delete(safeId);
            }
          });
          if (!result.deleted) {
            helpers.sendJson(
              res,
              404,
              { error: `Schedule '${safeId}' not found.` },
              SAFE_RESPONSE_HEADERS,
            );
            return true;
          }
          helpers.sendJson(res, 200, { deleted: true, id: safeId }, SAFE_RESPONSE_HEADERS);
          return true;
        }

        // PUT /api/schedules/:id
        let rawBody: Record<string, unknown>;
        try {
          rawBody = await helpers.readJsonBody(req);
        } catch (err) {
          const status =
            typeof (err as { statusCode?: unknown })?.statusCode === "number"
              ? (err as { statusCode: number }).statusCode
              : 400;
          const msg =
            status < 500 ? safeHttpError(err, "Invalid JSON body.") : "Internal server error.";
          helpers.sendJson(res, status, { error: msg }, SAFE_RESPONSE_HEADERS);
          return true;
        }
        if (closed) {
          helpers.sendJson(
            res,
            503,
            { error: "Scheduler service is closed." },
            SAFE_RESPONSE_HEADERS,
          );
          return true;
        }
        if (!isPlainObject(rawBody)) {
          helpers.sendJson(
            res,
            400,
            { error: "Request body must be a plain JSON object." },
            SAFE_RESPONSE_HEADERS,
          );
          return true;
        }
        if (rawBody.id !== undefined && rawBody.id !== safeId) {
          helpers.sendJson(
            res,
            400,
            {
              error: "Body 'id' must match URL schedule ID.",
            },
            SAFE_RESPONSE_HEADERS,
          );
          return true;
        }
        if (deletingScheduleIds.has(safeId)) {
          helpers.sendJson(
            res,
            409,
            { error: `Schedule '${safeId}' is currently being deleted.` },
            SAFE_RESPONSE_HEADERS,
          );
          return true;
        }

        try {
          const schedule = await trackMutation(async () => {
            const shouldUpsert =
              rawBody.kind !== undefined &&
              (rawBody.intervalMinutes !== undefined ||
                rawBody.utcHour !== undefined ||
                getSchedule(deps.store, safeId, homeDir) === null);
            return shouldUpsert
              ? upsertSchedule(deps.store, copyWithInjectedId(rawBody, safeId), {
                  nowMs: nowFn(),
                  homeDir,
                })
              : updateSchedule(deps.store, safeId, rawBody, {
                  nowMs: nowFn(),
                  homeDir,
                });
          });
          helpers.sendJson(res, 200, { schedule }, SAFE_RESPONSE_HEADERS);
        } catch (err) {
          if (err instanceof ScheduleNotFoundError) {
            helpers.sendJson(res, 404, { error: safeHttpError(err) }, SAFE_RESPONSE_HEADERS);
            return true;
          }
          if (err instanceof ScheduleConflictError) {
            helpers.sendJson(res, 409, { error: safeHttpError(err) }, SAFE_RESPONSE_HEADERS);
            return true;
          }
          if (err instanceof ScheduleValidationError) {
            helpers.sendJson(res, 400, { error: safeHttpError(err) }, SAFE_RESPONSE_HEADERS);
            return true;
          }
          throw err;
        }
        return true;
      }

      // Run route: POST /api/schedules/:id/run
      if (segments.length === 2 && segments[0] && segments[1] === "run") {
        if (method !== "POST") {
          sendMethodNotAllowed(res, helpers, method, "/api/schedules/:id/run", "POST");
          return true;
        }

        // Fail-closed admin check BEFORE query/path/body parsing.
        helpers.assertAdminAuthorized(req);

        const qp = validateEmptyQueryParams(url, req.url, homeDir);
        if (!qp.ok) {
          helpers.sendJson(
            res,
            400,
            { error: scrubSchedulerText(qp.error, homeDir) },
            SAFE_RESPONSE_HEADERS,
          );
          return true;
        }
        let safeId: string;
        try {
          safeId = decodeScheduleIdSegment(segments[0], homeDir);
        } catch (err) {
          helpers.sendJson(
            res,
            400,
            { error: safeHttpError(err, "Invalid schedule ID.") },
            SAFE_RESPONSE_HEADERS,
          );
          return true;
        }
        if (closed) {
          helpers.sendJson(
            res,
            503,
            { error: "Scheduler service is closed." },
            SAFE_RESPONSE_HEADERS,
          );
          return true;
        }

        let rawBody: Record<string, unknown>;
        try {
          rawBody = await helpers.readJsonBody(req);
        } catch (err) {
          const status =
            typeof (err as { statusCode?: unknown })?.statusCode === "number"
              ? (err as { statusCode: number }).statusCode
              : 400;
          const msg =
            status < 500 ? safeHttpError(err, "Invalid JSON body.") : "Internal server error.";
          helpers.sendJson(res, status, { error: msg }, SAFE_RESPONSE_HEADERS);
          return true;
        }
        if (closed) {
          helpers.sendJson(
            res,
            503,
            { error: "Scheduler service is closed." },
            SAFE_RESPONSE_HEADERS,
          );
          return true;
        }
        let parsedRun: { dryRun: boolean };
        try {
          parsedRun = parseRunBody(rawBody, homeDir);
        } catch (err) {
          if (err instanceof ScheduleValidationError) {
            helpers.sendJson(res, 400, { error: safeHttpError(err) }, SAFE_RESPONSE_HEADERS);
            return true;
          }
          throw err;
        }

        try {
          const outcome = await service.runScheduleNow(safeId, {
            dryRun: parsedRun.dryRun,
            nowMs: nowFn(),
          });
          helpers.sendJson(res, 200, outcome, SAFE_RESPONSE_HEADERS);
        } catch (err) {
          if (err instanceof SchedulerClosedError) {
            helpers.sendJson(res, 503, { error: safeHttpError(err) }, SAFE_RESPONSE_HEADERS);
            return true;
          }
          if (err instanceof ScheduleConflictError) {
            helpers.sendJson(res, 409, { error: safeHttpError(err) }, SAFE_RESPONSE_HEADERS);
            return true;
          }
          if (err instanceof ScheduleNotFoundError) {
            helpers.sendJson(res, 404, { error: safeHttpError(err) }, SAFE_RESPONSE_HEADERS);
            return true;
          }
          if (err instanceof ScheduleValidationError) {
            helpers.sendJson(res, 400, { error: safeHttpError(err) }, SAFE_RESPONSE_HEADERS);
            return true;
          }
          throw err;
        }
        return true;
      }

      helpers.sendJson(
        res,
        404,
        { error: scrubSchedulerText(`Not found: ${method} ${pathname}`, homeDir) },
        SAFE_RESPONSE_HEADERS,
      );
      return true;
    },
  };

  return service;
}
