import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import net from "node:net";
import path from "node:path";
import type { AdapterRegistry, CompletionMessage } from "@headrace/adapters";
import {
  type AccountRecord,
  AuthBroker,
  HIVE_BLACKBOARD_KINDS,
  HIVE_LEASE_MODES,
  HIVE_SIGNAL_KINDS,
  type HeadraceStore,
  type HiveBlackboardKind,
  type HiveCoordinationStore,
  type HiveLeaseMode,
  type HiveMemoryStore,
  HiveNotFoundError,
  type HiveRecord,
  type HiveRecordKind,
  type HiveScopeLease,
  type HiveSignal,
  type HiveSignalKind,
  HiveValidationError,
  type ModelFamily,
  type QuotaReservationBook,
  type QuotaTrajectoryTracker,
  RequestPacer,
  type RoutingPreset,
  TRUST_TIER_RANK,
  type TaskClass,
  type TrustTier,
  UNAVAILABLE_HEALTH_STATES,
  acquireVaultLock,
  assertSafeRecordId,
  assertSafeWorkspaceId,
  buildSpilloverLedgerEntry,
  computeHiveContentHash,
  effectiveHealthState,
  isIsolatedFromAdversarialReview,
  mergeQuotaSnapshot,
  redactPotentialSecrets,
  resolveHeadraceHome,
  routeTask,
  sanitizeTags,
} from "@headrace/core";

const MAX_PROXY_BODY_BYTES = 512 * 1024; // 512 KiB
const MAX_UNIX_SOCKET_PATH_BYTES = 100; // macOS sun_path safety margin (< 104)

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

export interface SandboxBrokerProxyOptions {
  /** Path to the private 0600 Unix domain socket. Defaults to $HEADRACE_HOME/run/broker-<id>.sock. */
  socketPath?: string;
  headraceHome?: string;
  accounts: AccountRecord[];
  adapters: AdapterRegistry;
  authBroker?: AuthBroker;
  pacer?: RequestPacer;
  store?: HeadraceStore;
  /** Maximum completion requests this sandbox session may execute (default 50). */
  maxRequests?: number;
  /** Fixed trust tier floor enforced for all requests from this sandbox (default "private"). */
  trustTier?: TrustTier;
  /** Enforce zero-data-retention for all requests from this sandbox. */
  requireZeroDataRetention?: boolean;
  /** Optional allowlist of task classes this sandbox may invoke. */
  allowedTaskClasses?: TaskClass[];
  /** Routing preset enforced by the broker (default "balanced"). */
  preset?: RoutingPreset;
  /** Optional Hive store + workspace ID exposing zero-credential `/v1/hive/query` and quarantined `/v1/hive/post` to the sandbox. */
  hiveStore?: HiveMemoryStore;
  /** Optional HiveCoordinationStore exposing trust-clamped leases & quarantined delta signals to the sandbox. */
  coordinationStore?: HiveCoordinationStore;
  /** Fixed sandbox agent identifier used for lease ownership & signal provenance. */
  sandboxAgentId?: string;
  /** Optional trajectory tracker supplying burn-velocity forecasts to sandbox completions. */
  trajectoryTracker?: QuotaTrajectoryTracker;
  /** Optional shared in-flight quota reservation book so sandbox completions respect concurrent reservations. */
  quotaReservations?: QuotaReservationBook;
  workspaceId?: string;
  /** Maximum Hive blackboard operations permitted for this sandbox session (default 100). */
  maxHiveRequests?: number;
  /** Optional adversarial isolation context withholding author rationale on `/v1/hive/query`. */
  adversarialIsolation?: {
    reviewedStageId: string;
    runId?: string;
    reviewedAuthorFamily?: ModelFamily;
    reviewedAuthorAccountId?: string;
    reviewerFamily?: ModelFamily;
    reviewerAccountId?: string;
  };
  nowMs?: () => number;
}

export interface RunningSandboxBrokerProxy {
  socketPath: string;
  sandboxToken: string;
  maxRequests: number;
  getRequestsUsed(): number;
  close(): Promise<void>;
}

function constantTimeEquals(a: string, b: string): boolean {
  const ha = createHash("sha256").update(a, "utf8").digest();
  const hb = createHash("sha256").update(b, "utf8").digest();
  return timingSafeEqual(ha, hb);
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function createSandboxAccountScrubber(accounts: AccountRecord[]): {
  scrubText: (text: string | undefined) => string | undefined;
  scrubRecord: (record: HiveRecord) => HiveRecord;
  scrubSignal: (signal: HiveSignal) => HiveSignal;
  scrubLease: (lease: HiveScopeLease) => HiveScopeLease;
} {
  const rawTerms = [
    ...new Set(accounts.flatMap((a) => [a.id.trim(), a.label.trim()]).filter((s) => s.length >= 2)),
  ].sort((a, b) => b.length - a.length);
  const patterns = rawTerms.map((term) => new RegExp(escapeRegExp(term), "gi"));

  // Non-alphanumeric redaction marker ("[•••]") contributes zero BM25 tokens in `tokenizeForHive`,
  // ensuring pre-BM25 record scrubbing leaves zero token, IDF, docLen, or score side channels.
  const scrubText = (text: string | undefined): string | undefined => {
    if (!text || patterns.length === 0) return text;
    let out = text;
    for (const pat of patterns) {
      out = out.replace(pat, "[•••]");
    }
    return out;
  };

  const scrubRecord = (record: HiveRecord): HiveRecord => {
    const title = scrubText(record.title) ?? record.title;
    const summary = scrubText(record.summary) ?? record.summary;
    const details = scrubText(record.details);
    const staleReason = scrubText(record.staleReason);
    const tags = record.tags
      .map((tag) => scrubText(tag) ?? tag)
      .filter((tag) => !tag.includes("[•••]"));
    return {
      schemaVersion: record.schemaVersion,
      id: record.id,
      workspaceId: record.workspaceId,
      repoId: record.repoId,
      scope: record.scope,
      kind: record.kind,
      title,
      summary,
      ...(details !== undefined ? { details } : {}),
      relatedFiles: [...record.relatedFiles],
      tags,
      trustTier: record.trustTier,
      ...(record.requireZeroDataRetention ? { requireZeroDataRetention: true } : {}),
      verificationStatus: record.verificationStatus,
      status: record.status,
      staleness: record.staleness,
      ...(staleReason !== undefined ? { staleReason } : {}),
      // Recompute contentHash over scrubbed text so original pre-scrubbed hashes cannot
      // act as an offline dictionary oracle for pooled account IDs/labels.
      contentHash: computeHiveContentHash({
        kind: record.kind,
        title,
        summary,
        relatedFiles: record.relatedFiles,
      }),
      confirmations: record.confirmations,
      ...(record.supersedesId ? { supersedesId: record.supersedesId } : {}),
      ...(record.supersedesIds ? { supersedesIds: [...record.supersedesIds] } : {}),
      ...(record.supersededById ? { supersededById: record.supersededById } : {}),
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      ...(record.expiresAt ? { expiresAt: record.expiresAt } : {}),
      provenance: {
        origin: record.provenance.origin,
        stageId: scrubText(record.provenance.stageId),
        commitSha: record.provenance.commitSha,
        evidencePackId: record.provenance.evidencePackId,
      },
    };
  };

  const scrubSignal = (signal: HiveSignal): HiveSignal => ({
    seq: signal.seq,
    signalId: signal.signalId,
    workspaceId: signal.workspaceId,
    kind: signal.kind,
    origin: signal.origin,
    quarantined: signal.quarantined,
    fromAgentId: scrubText(signal.fromAgentId) ?? signal.fromAgentId,
    ...(signal.fromRole ? { fromRole: scrubText(signal.fromRole) ?? signal.fromRole } : {}),
    ...(signal.fromModelFamily ? { fromModelFamily: signal.fromModelFamily } : {}),
    ...(signal.runId ? { runId: scrubText(signal.runId) ?? signal.runId } : {}),
    ...(signal.stageId ? { stageId: scrubText(signal.stageId) ?? signal.stageId } : {}),
    ...(signal.toAgentId ? { toAgentId: scrubText(signal.toAgentId) ?? signal.toAgentId } : {}),
    ...(signal.toRole ? { toRole: scrubText(signal.toRole) ?? signal.toRole } : {}),
    scopeFiles: [...signal.scopeFiles],
    summary: scrubText(signal.summary) ?? signal.summary,
    ...(signal.refRecordId ? { refRecordId: signal.refRecordId } : {}),
    ...(signal.refLeaseId ? { refLeaseId: signal.refLeaseId } : {}),
    trustTier: signal.trustTier,
    ...(signal.requireZeroDataRetention ? { requireZeroDataRetention: true } : {}),
    createdAt: signal.createdAt,
    expiresAt: signal.expiresAt,
  });

  const scrubLease = (lease: HiveScopeLease): HiveScopeLease => ({
    leaseId: lease.leaseId,
    workspaceId: lease.workspaceId,
    origin: lease.origin,
    quarantined: lease.quarantined,
    trustTier: lease.trustTier,
    ...(lease.requireZeroDataRetention ? { requireZeroDataRetention: true } : {}),
    agentId: scrubText(lease.agentId) ?? lease.agentId,
    ...(lease.role ? { role: scrubText(lease.role) ?? lease.role } : {}),
    ...(lease.runId ? { runId: scrubText(lease.runId) ?? lease.runId } : {}),
    ...(lease.stageId ? { stageId: scrubText(lease.stageId) ?? lease.stageId } : {}),
    ...(lease.modelFamily ? { modelFamily: lease.modelFamily } : {}),
    mode: lease.mode,
    scopePaths: [...lease.scopePaths],
    intent: scrubText(lease.intent) ?? lease.intent,
    ...(lease.expectedDeliverable
      ? { expectedDeliverable: scrubText(lease.expectedDeliverable) ?? lease.expectedDeliverable }
      : {}),
    createdAt: lease.createdAt,
    updatedAt: lease.updatedAt,
    expiresAt: lease.expiresAt,
  });

  return { scrubText, scrubRecord, scrubSignal, scrubLease };
}

function isAuthorized(req: IncomingMessage, expectedToken: string): boolean {
  const authHeader = req.headers.authorization;
  if (typeof authHeader === "string") {
    const match = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
    if (match?.[1] && constantTimeEquals(match[1], expectedToken)) {
      return true;
    }
  }
  const apiKey = req.headers["x-api-key"];
  if (typeof apiKey === "string" && apiKey.trim().length > 0) {
    if (constantTimeEquals(apiKey.trim(), expectedToken)) {
      return true;
    }
  }
  return false;
}

function assertNotSymlink(targetPath: string): void {
  try {
    const stat = fs.lstatSync(targetPath);
    if (stat.isSymbolicLink()) {
      throw new Error(`Refusing to bind broker socket on symlinked path: ${targetPath}`);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    throw err;
  }
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > MAX_PROXY_BODY_BYTES) {
      throw Object.assign(new Error("Request body exceeds 512 KiB sandbox proxy limit."), {
        statusCode: 413,
      });
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) return {};
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw Object.assign(new Error("Request body must be a JSON object."), { statusCode: 400 });
    }
    return parsed as Record<string, unknown>;
  } catch (err) {
    if ((err as { statusCode?: number }).statusCode) throw err;
    throw Object.assign(new Error("Invalid JSON request body."), { statusCode: 400 });
  }
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  const serialized = `${JSON.stringify(body)}\n`;
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(serialized);
}

/**
 * Starts a scoped, zero-credential Unix-domain-socket Auth Broker proxy for a
 * single sandbox session. The sandbox receives ONLY the socket mount and a
 * short-lived random `sandboxToken`; raw provider OAuth tokens and API keys
 * never cross into the container or VM.
 */
export async function startSandboxBrokerProxy(
  options: SandboxBrokerProxyOptions,
): Promise<RunningSandboxBrokerProxy> {
  const maxRequests = options.maxRequests ?? 50;
  if (!Number.isInteger(maxRequests) || maxRequests < 1) {
    // A non-integer (e.g. NaN from Number("abc")) would make every budget check false and
    // silently remove the limit, so reject it instead of clamping.
    throw new Error(
      `Invalid broker maxRequests: ${String(options.maxRequests)} (must be a positive integer).`,
    );
  }
  const maxHiveRequests = options.maxHiveRequests ?? 100;
  if (!Number.isInteger(maxHiveRequests) || maxHiveRequests < 1) {
    throw new Error(
      `Invalid broker maxHiveRequests: ${String(options.maxHiveRequests)} (must be a positive integer).`,
    );
  }
  const trustTier: TrustTier = options.trustTier ?? "private";
  if (!Object.hasOwn(TRUST_TIER_RANK, trustTier)) {
    throw new Error(`Invalid broker trustTier: '${String(trustTier)}'.`);
  }
  const requireZeroDataRetention =
    options.requireZeroDataRetention === true || trustTier === "regulated";
  if (
    options.adversarialIsolation &&
    (typeof options.adversarialIsolation.reviewedStageId !== "string" ||
      !options.adversarialIsolation.reviewedStageId.trim())
  ) {
    throw new Error(
      "Invalid broker adversarialIsolation.reviewedStageId (must be a non-empty string).",
    );
  }
  const hiveStore = options.hiveStore;
  const coordinationStore = options.coordinationStore;
  const hiveWorkspaceId =
    hiveStore || coordinationStore
      ? assertSafeWorkspaceId(options.workspaceId ?? "default-workspace")
      : undefined;
  const sandboxAgentId =
    typeof options.sandboxAgentId === "string" && options.sandboxAgentId.trim()
      ? options.sandboxAgentId.trim().slice(0, 64)
      : `sandbox-${randomBytes(4).toString("hex")}`;
  const headraceHome = resolveHeadraceHome(options.headraceHome);
  const runDir = path.join(headraceHome, "run");
  const socketPath =
    options.socketPath ?? path.join(runDir, `broker-${randomUUID().slice(0, 8)}.sock`);

  if (Buffer.byteLength(socketPath, "utf8") >= MAX_UNIX_SOCKET_PATH_BYTES) {
    throw new Error(
      `Unix socket path '${socketPath}' exceeds ${MAX_UNIX_SOCKET_PATH_BYTES - 1} bytes (macOS sun_path limit).`,
    );
  }

  const socketParent = path.dirname(socketPath);
  assertNotSymlink(socketParent);
  const parentExisted = fs.existsSync(socketParent);
  fs.mkdirSync(socketParent, { recursive: true, mode: 0o700 });
  assertNotSymlink(socketParent);
  if (!parentExisted || socketParent === runDir) {
    // Only tighten directories Headrace owns; never silently chmod a caller's directory.
    try {
      fs.chmodSync(socketParent, 0o700);
    } catch {
      // Ignore on filesystems without POSIX chmod.
    }
  }
  if (process.platform !== "win32") {
    // Whoever created it, the socket directory must end up private: another user who can
    // write it (or who created it first) could swap the socket between creation and chmod.
    const st = fs.lstatSync(socketParent);
    const ownedByUs = typeof process.getuid !== "function" || st.uid === process.getuid();
    if (st.isSymbolicLink() || !st.isDirectory() || !ownedByUs || (st.mode & 0o022) !== 0) {
      throw new Error(
        `Broker socket directory '${socketParent}' must be owned by the current user and not group/other-writable.`,
      );
    }
  }

  // Hold a start lock from the liveness probe until the new socket is bound, so two brokers
  // starting on the same path cannot both treat it as stale and orphan one another.
  const startLock = await acquireVaultLock(socketParent, `${path.basename(socketPath)}.start`, {
    timeoutMs: 10_000,
  });
  let startLockReleased = false;
  const releaseStartLock = () => {
    if (startLockReleased) return;
    startLockReleased = true;
    try {
      startLock.release();
    } catch {
      // Stale reclamation will clean up.
    }
  };

  let existingSocket = false;
  try {
    const existing = fs.lstatSync(socketPath);
    if (existing.isSymbolicLink() || !existing.isSocket()) {
      throw new Error(`Refusing to overwrite non-socket file at '${socketPath}'.`);
    }
    existingSocket = true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      // Every early exit must release the start lock, or a retry would wait it out.
      releaseStartLock();
      throw err;
    }
  }
  if (existingSocket) {
    // Only replace a stale socket; never steal one that a live broker is still serving.
    const live = await new Promise<boolean>((resolve) => {
      const probe = net.connect(socketPath);
      const timer = setTimeout(() => {
        // No answer in time: assume a busy live broker rather than steal its socket.
        probe.destroy();
        resolve(true);
      }, 1_000);
      probe.once("connect", () => {
        clearTimeout(timer);
        probe.destroy();
        resolve(true);
      });
      probe.once("error", (err: NodeJS.ErrnoException) => {
        clearTimeout(timer);
        // Only a refused/missing endpoint proves the socket is stale; anything else
        // (e.g. EAGAIN on a full backlog) may be a live broker.
        resolve(!(err.code === "ECONNREFUSED" || err.code === "ENOENT"));
      });
    });
    if (live) {
      releaseStartLock();
      throw new Error(`Broker socket '${socketPath}' is already in use by a running broker.`);
    }
    try {
      fs.unlinkSync(socketPath);
    } catch (err) {
      releaseStartLock();
      throw err;
    }
  }

  const sandboxToken = randomBytes(24).toString("hex");
  const authBroker = options.authBroker ?? new AuthBroker();
  const pacer = options.pacer ?? new RequestPacer();
  const nowFn = options.nowMs ?? (() => Date.now());
  const allowedTaskSet = options.allowedTaskClasses ? new Set(options.allowedTaskClasses) : null;
  const preset = options.preset ?? "balanced";
  let requestsUsed = 0;
  let hiveRequestsUsed = 0;

  const server = http.createServer(async (req, res) => {
    try {
      if (!isAuthorized(req, sandboxToken)) {
        sendJson(res, 401, { error: "Unauthorized sandbox broker request." });
        return;
      }

      const method = (req.method ?? "GET").toUpperCase();
      const pathname = (req.url ?? "/").split("?")[0] ?? "/";

      if (method === "GET" && pathname === "/health") {
        sendJson(res, 200, {
          ok: true,
          requestsUsed,
          maxRequests,
          remainingRequests: Math.max(0, maxRequests - requestsUsed),
          trustTier,
          requireZeroDataRetention,
        });
        return;
      }

      if (method === "POST" && pathname === "/v1/chat/completions") {
        if (requestsUsed >= maxRequests) {
          sendJson(res, 429, {
            error: {
              type: "sandbox_budget_exceeded",
              message: `Sandbox broker request budget exhausted (${maxRequests}/${maxRequests}).`,
            },
          });
          return;
        }

        const body = await readJsonBody(req);
        if (!Array.isArray(body.messages) || body.messages.length === 0) {
          sendJson(res, 400, {
            error: {
              type: "invalid_request_error",
              message: "messages must be a non-empty array.",
            },
          });
          return;
        }

        const messages: CompletionMessage[] = [];
        for (const rawMsg of body.messages) {
          if (!rawMsg || typeof rawMsg !== "object") continue;
          const m = rawMsg as { role?: unknown; content?: unknown };
          if (
            (m.role === "system" ||
              m.role === "user" ||
              m.role === "assistant" ||
              m.role === "tool") &&
            typeof m.content === "string"
          ) {
            messages.push({ role: m.role, content: m.content });
          }
        }
        if (messages.length === 0) {
          sendJson(res, 400, {
            error: { type: "invalid_request_error", message: "No valid messages provided." },
          });
          return;
        }

        let taskClass: TaskClass = "backend_implementation";
        if (body.task_class !== undefined) {
          if (
            typeof body.task_class !== "string" ||
            !VALID_TASK_CLASSES.has(body.task_class as TaskClass)
          ) {
            sendJson(res, 400, {
              error: {
                type: "invalid_request_error",
                message: `Invalid task_class '${String(body.task_class).slice(0, 64)}'.`,
              },
            });
            return;
          }
          taskClass = body.task_class as TaskClass;
        }
        if (allowedTaskSet && !allowedTaskSet.has(taskClass)) {
          sendJson(res, 403, {
            error: {
              type: "forbidden_task_class",
              message: `Sandbox is not permitted to invoke task class '${taskClass}'.`,
            },
          });
          return;
        }

        // Re-check and reserve budget synchronously AFTER await readJsonBody(req)
        // so concurrent connections can never TOCTOU-bypass maxRequests.
        if (requestsUsed >= maxRequests) {
          sendJson(res, 429, {
            error: {
              type: "sandbox_budget_exceeded",
              message: `Sandbox broker request budget exhausted (${maxRequests}/${maxRequests}).`,
            },
          });
          return;
        }
        requestsUsed += 1;

        const abortController = new AbortController();
        res.on("close", () => {
          if (!res.writableEnded) abortController.abort();
        });

        const attemptedAccounts: string[] = [];
        const requestedModel =
          typeof body.model === "string" && body.model.trim() && body.model !== "auto"
            ? body.model.trim()
            : undefined;
        let lastError = "No eligible account available.";

        for (let attempt = 1; attempt <= Math.min(options.accounts.length + 2, 6); attempt += 1) {
          const tickNow = nowFn();
          authBroker.reconcileClock(options.accounts, tickNow);

          const decision = routeTask(
            options.accounts,
            {
              promptSummary: messages[messages.length - 1]?.content.slice(0, 120) ?? "",
              taskClass,
              weight: "medium",
              preset,
              preferredModel: requestedModel,
              trustTier,
              requireZeroDataRetention,
              excludeAccountIds: attemptedAccounts,
            },
            {
              nowMs: tickNow,
              trajectories: options.trajectoryTracker?.forecastPool(options.accounts, tickNow),
              providerHealthMultipliers: authBroker.getProviderHealthMultipliers(tickNow),
              quotaReservations: options.quotaReservations,
            },
          );

          if (!decision.selected) {
            // Router explanations name pooled accounts; sandboxes only learn that none fit.
            lastError = "No eligible account available for this request.";
            break;
          }

          const selected = decision.selected;
          const account = options.accounts.find((a) => a.id === selected.accountId);
          if (!account) break;

          account.activeTasks += 1;
          let brokerRes: ReturnType<QuotaReservationBook["reserveForTaskWeight"]> | null = null;
          let result: Awaited<ReturnType<AdapterRegistry["complete"]>> | null = null;
          let skipped = false;
          try {
            brokerRes =
              options.quotaReservations && account.quota.windows.length > 0
                ? options.quotaReservations.reserveForTaskWeight(
                    account.id,
                    "medium",
                    300_000,
                    tickNow,
                  )
                : null;
            try {
              await pacer.waitForSlot(account, abortController.signal);
            } catch (err) {
              if (abortController.signal.aborted) return;
              lastError = err instanceof Error ? err.message : String(err);
              skipped = true;
            }
            if (!skipped && UNAVAILABLE_HEALTH_STATES.has(effectiveHealthState(account, nowFn()))) {
              attemptedAccounts.push(account.id);
              skipped = true;
            }
            if (!skipped) {
              try {
                result = await options.adapters.complete(
                  account,
                  { model: selected.modelId, messages },
                  abortController.signal,
                );
              } catch (adapterErr) {
                result = {
                  ok: false,
                  error: {
                    accountId: account.id,
                    provider: account.provider,
                    modelId: selected.modelId,
                    message: adapterErr instanceof Error ? adapterErr.message : String(adapterErr),
                  },
                };
              }
            }
          } finally {
            if (brokerRes) options.quotaReservations?.release(brokerRes.id);
            account.activeTasks = Math.max(0, account.activeTasks - 1);
          }

          if (skipped || !result) continue;

          const doneNow = nowFn();
          if (result.ok) {
            authBroker.recordSuccess(account, doneNow);
            if (result.response.updatedQuota) {
              account.quota = mergeQuotaSnapshot(account.quota, result.response.updatedQuota);
              options.trajectoryTracker?.recordSnapshot(
                account.id,
                result.response.updatedQuota,
                doneNow,
              );
            }
            if (options.store) {
              try {
                options.store.appendLedgerEntry(
                  buildSpilloverLedgerEntry({
                    account,
                    modelId: selected.modelId,
                    taskClass,
                    promptTokens: result.response.usage.promptTokens,
                    completionTokens: result.response.usage.completionTokens,
                    nowMs: doneNow,
                  }),
                );
              } catch {
                // A ledger write failure must not turn a paid, successful completion into an error.
              }
            }
            sendJson(res, 200, {
              id: result.response.id,
              object: "chat.completion",
              created: Math.floor(doneNow / 1000),
              model: result.response.model,
              choices: [
                {
                  index: 0,
                  message: { role: "assistant", content: result.response.content },
                  finish_reason: result.response.finishReason,
                },
              ],
              usage: {
                prompt_tokens: result.response.usage.promptTokens,
                completion_tokens: result.response.usage.completionTokens,
                total_tokens: result.response.usage.totalTokens,
              },
            });
            return;
          }

          if (result.error.aborted || abortController.signal.aborted) return;
          const failover = authBroker.recordError(
            account,
            { ...result.error, modelId: result.error.modelId ?? selected.modelId },
            doneNow,
          );
          // Sandboxes get the error class only, never pooled account labels or ids.
          lastError = `Upstream ${failover.errorClass} on attempt ${attempt}.`;
          if (failover.action === "compact_or_fail_fast") {
            sendJson(res, 400, { error: { type: "invalid_request_error", message: lastError } });
            return;
          }
          if (failover.action !== "reroute_capable_model") {
            attemptedAccounts.push(account.id);
          }
        }

        sendJson(res, 503, { error: { type: "pool_exhausted", message: lastError } });
        return;
      }

      if (hiveStore && hiveWorkspaceId && method === "POST" && pathname === "/v1/hive/query") {
        if (hiveRequestsUsed >= maxHiveRequests) {
          sendJson(res, 429, {
            error: {
              type: "sandbox_hive_budget_exceeded",
              message: `Sandbox Hive query/post budget exhausted (${maxHiveRequests}/${maxHiveRequests}).`,
            },
          });
          return;
        }
        const body = await readJsonBody(req);
        if (hiveRequestsUsed >= maxHiveRequests) {
          sendJson(res, 429, {
            error: {
              type: "sandbox_hive_budget_exceeded",
              message: `Sandbox Hive query/post budget exhausted (${maxHiveRequests}/${maxHiveRequests}).`,
            },
          });
          return;
        }
        hiveRequestsUsed += 1;

        const { scrubRecord } = createSandboxAccountScrubber(options.accounts);
        const query = typeof body.query === "string" ? body.query.slice(0, 500) : undefined;
        const focusFiles = Array.isArray(body.focusFiles)
          ? body.focusFiles.filter((f): f is string => typeof f === "string").slice(0, 16)
          : undefined;
        const rawLimit =
          typeof body.limit === "number" && Number.isInteger(body.limit) ? body.limit : 12;
        const limit = Math.max(1, Math.min(rawLimit, 30));

        // Clamp maxTrustTier to the sandbox's fixed trustTier ceiling; quarantined items never returned.
        let effectiveMaxTier: TrustTier = trustTier;
        if (
          typeof body.maxTrustTier === "string" &&
          Object.hasOwn(TRUST_TIER_RANK, body.maxTrustTier)
        ) {
          const reqTier = body.maxTrustTier as TrustTier;
          if (TRUST_TIER_RANK[reqTier] < TRUST_TIER_RANK[trustTier]) {
            effectiveMaxTier = reqTier;
          }
        }

        const iso = options.adversarialIsolation;
        // Scrub pooled account IDs/labels via `transformRecord` BEFORE BM25 tokenization & scoring
        // and leave `query` untouched so neither `score`, `matchedTerms`, nor exact-ID query
        // pre-stripping can act as an account enumeration oracle.
        const sanitizedHits = hiveStore.query({
          workspaceId: hiveWorkspaceId,
          query,
          focusFiles,
          maxTrustTier: effectiveMaxTier,
          allowZeroDataRetention: requireZeroDataRetention,
          includeStale: body.includeStale !== false,
          includeQuarantined: false,
          filter: (rec) => {
            if (
              (rec.requireZeroDataRetention || rec.trustTier === "regulated") &&
              !requireZeroDataRetention
            ) {
              return false;
            }
            if (iso) {
              return !isIsolatedFromAdversarialReview(
                rec,
                { crossFamilyReviewOf: iso.reviewedStageId },
                iso.runId,
                iso.reviewedAuthorFamily,
                iso.reviewedAuthorAccountId,
                iso.reviewerFamily,
                iso.reviewerAccountId,
              );
            }
            return true;
          },
          transformRecord: scrubRecord,
          limit,
          nowMs: nowFn(),
        });

        sendJson(res, 200, { workspaceId: hiveWorkspaceId, hits: sanitizedHits });
        return;
      }

      if (hiveStore && hiveWorkspaceId && method === "POST" && pathname === "/v1/hive/post") {
        if (hiveRequestsUsed >= maxHiveRequests) {
          sendJson(res, 429, {
            error: {
              type: "sandbox_hive_budget_exceeded",
              message: `Sandbox Hive query/post budget exhausted (${maxHiveRequests}/${maxHiveRequests}).`,
            },
          });
          return;
        }
        const body = await readJsonBody(req);
        const rawKind = typeof body.kind === "string" ? body.kind.trim() : "fact";
        if (!HIVE_BLACKBOARD_KINDS.has(rawKind as HiveBlackboardKind)) {
          sendJson(res, 400, {
            error: {
              type: "invalid_request_error",
              message: `Invalid sandbox blackboard kind '${rawKind.slice(0, 48)}'.`,
            },
          });
          return;
        }
        const title = typeof body.title === "string" ? body.title.trim() : "";
        const summary = typeof body.summary === "string" ? body.summary.trim() : "";
        if (!title || !summary) {
          sendJson(res, 400, {
            error: {
              type: "invalid_request_error",
              message: "Sandbox blackboard post requires non-empty 'title' and 'summary'.",
            },
          });
          return;
        }

        if (hiveRequestsUsed >= maxHiveRequests) {
          sendJson(res, 429, {
            error: {
              type: "sandbox_hive_budget_exceeded",
              message: `Sandbox Hive query/post budget exhausted (${maxHiveRequests}/${maxHiveRequests}).`,
            },
          });
          return;
        }
        hiveRequestsUsed += 1;

        // Force origin="sandbox" unconditionally so HiveMemoryStore quarantines the write on the blackboard.
        const posted = await hiveStore.post(
          {
            workspaceId: hiveWorkspaceId,
            scope: "blackboard",
            kind: rawKind as HiveRecordKind,
            title,
            summary,
            details: typeof body.details === "string" ? body.details : undefined,
            relatedFiles: Array.isArray(body.relatedFiles)
              ? body.relatedFiles.filter((f): f is string => typeof f === "string")
              : undefined,
            tags: Array.isArray(body.tags)
              ? body.tags.filter((t): t is string => typeof t === "string")
              : undefined,
            trustTier,
            requireZeroDataRetention,
            verificationStatus: "quarantined",
            provenance: {
              origin: "sandbox",
              stageId:
                typeof body.stageId === "string" ? body.stageId.trim().slice(0, 64) : undefined,
            },
          },
          nowFn(),
        );

        // Do NOT run host-pool `options.accounts` scrubber over sandbox-submitted input (prevents
        // echoed-redaction dictionary probing of pooled account IDs/labels) and return only
        // current-request redacted fields rather than merged details/tags from prior posts.
        const submittedDetails =
          typeof body.details === "string"
            ? redactPotentialSecrets(body.details).trim().slice(0, 16_000) || undefined
            : undefined;
        const submittedTags = Array.isArray(body.tags)
          ? sanitizeTags(body.tags.filter((t): t is string => typeof t === "string"))
          : [];
        const stageIdEcho =
          typeof body.stageId === "string" ? body.stageId.trim().slice(0, 64) : undefined;
        const receiptRecord = {
          ...posted.record,
          details: submittedDetails,
          tags: submittedTags,
          provenance: {
            origin: "sandbox" as const,
            ...(stageIdEcho ? { stageId: stageIdEcho } : {}),
          },
        };

        sendJson(res, 201, { record: receiptRecord, deduplicated: posted.deduplicated });
        return;
      }

      if (
        coordinationStore &&
        hiveWorkspaceId &&
        method === "POST" &&
        pathname === "/v1/hive/leases/claim"
      ) {
        // Adversarial reviewers cannot claim or probe peer leases.
        if (options.adversarialIsolation) {
          sendJson(res, 403, {
            error: {
              type: "adversarial_isolation_forbidden",
              message: "Scope lease coordination is disabled during adversarial review.",
            },
          });
          return;
        }
        if (hiveRequestsUsed >= maxHiveRequests) {
          sendJson(res, 429, {
            error: {
              type: "sandbox_hive_budget_exceeded",
              message: `Sandbox Hive budget exhausted (${maxHiveRequests}/${maxHiveRequests}).`,
            },
          });
          return;
        }
        const body = await readJsonBody(req);
        if (hiveRequestsUsed >= maxHiveRequests) {
          sendJson(res, 429, {
            error: {
              type: "sandbox_hive_budget_exceeded",
              message: `Sandbox Hive budget exhausted (${maxHiveRequests}/${maxHiveRequests}).`,
            },
          });
          return;
        }
        hiveRequestsUsed += 1;

        const rawMode = typeof body.mode === "string" ? body.mode.trim() : "exclusive_write";
        if (!HIVE_LEASE_MODES.has(rawMode as HiveLeaseMode)) {
          sendJson(res, 400, {
            error: {
              type: "invalid_request_error",
              message: `Invalid lease mode '${rawMode.slice(0, 48)}'.`,
            },
          });
          return;
        }
        const scopePaths = Array.isArray(body.scopePaths)
          ? body.scopePaths.filter((p): p is string => typeof p === "string")
          : [];
        const intent = typeof body.intent === "string" ? body.intent : "";
        const ttlMs =
          typeof body.ttlMs === "number" && Number.isFinite(body.ttlMs) ? body.ttlMs : undefined;

        // Sandbox leases are unconditionally quarantined and bound to the sandbox trust/ZDR ceiling.
        const claim = await coordinationStore.claimLease(
          {
            workspaceId: hiveWorkspaceId,
            origin: "sandbox",
            quarantined: true,
            trustTier,
            requireZeroDataRetention,
            agentId: sandboxAgentId,
            mode: rawMode as HiveLeaseMode,
            scopePaths,
            intent,
            ttlMs,
            allowConflict: false,
          },
          nowFn(),
        );
        const { scrubText } = createSandboxAccountScrubber(options.accounts);
        const safeConflicts = claim.conflicts.map((c) => ({
          ...c,
          ownerAgentId: scrubText(c.ownerAgentId) ?? c.ownerAgentId,
          intent: scrubText(c.intent) ?? c.intent,
        }));
        // Do NOT run host-pool `scrubLease`/`scrubText` over the sandbox's own newly submitted
        // lease intent (prevents echoed-redaction dictionary probing of pooled account IDs/labels).
        sendJson(res, claim.granted ? (claim.renewed ? 200 : 201) : 409, {
          granted: claim.granted,
          renewed: claim.renewed,
          lease: claim.lease
            ? {
                leaseId: claim.lease.leaseId,
                workspaceId: claim.lease.workspaceId,
                origin: claim.lease.origin,
                quarantined: claim.lease.quarantined,
                trustTier: claim.lease.trustTier,
                ...(claim.lease.requireZeroDataRetention ? { requireZeroDataRetention: true } : {}),
                agentId: claim.lease.agentId,
                mode: claim.lease.mode,
                scopePaths: [...claim.lease.scopePaths],
                intent: claim.lease.intent,
                createdAt: claim.lease.createdAt,
                updatedAt: claim.lease.updatedAt,
                expiresAt: claim.lease.expiresAt,
              }
            : null,
          conflicts: safeConflicts,
        });
        return;
      }

      if (
        coordinationStore &&
        hiveWorkspaceId &&
        method === "POST" &&
        pathname === "/v1/hive/leases/release"
      ) {
        if (options.adversarialIsolation) {
          sendJson(res, 403, {
            error: {
              type: "adversarial_isolation_forbidden",
              message: "Scope lease coordination is disabled during adversarial review.",
            },
          });
          return;
        }
        if (hiveRequestsUsed >= maxHiveRequests) {
          sendJson(res, 429, {
            error: {
              type: "sandbox_hive_budget_exceeded",
              message: `Sandbox Hive budget exhausted (${maxHiveRequests}/${maxHiveRequests}).`,
            },
          });
          return;
        }
        const body = await readJsonBody(req);
        if (hiveRequestsUsed >= maxHiveRequests) {
          sendJson(res, 429, {
            error: {
              type: "sandbox_hive_budget_exceeded",
              message: `Sandbox Hive budget exhausted (${maxHiveRequests}/${maxHiveRequests}).`,
            },
          });
          return;
        }
        hiveRequestsUsed += 1;

        const rawLeaseId = typeof body.leaseId === "string" ? body.leaseId.trim() : "";
        if (!rawLeaseId || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}$/.test(rawLeaseId)) {
          sendJson(res, 400, {
            error: { type: "invalid_request_error", message: "Invalid or missing 'leaseId'." },
          });
          return;
        }
        const leaseId = assertSafeRecordId(rawLeaseId);
        const released = await coordinationStore.releaseLease({
          workspaceId: hiveWorkspaceId,
          leaseId,
          agentId: sandboxAgentId,
          origin: "sandbox",
          force: false,
          nowMs: nowFn(),
        });
        sendJson(res, 200, { released: released.released, leaseId: released.leaseId });
        return;
      }

      if (
        coordinationStore &&
        hiveWorkspaceId &&
        method === "POST" &&
        pathname === "/v1/hive/signals/poll"
      ) {
        if (hiveRequestsUsed >= maxHiveRequests) {
          sendJson(res, 429, {
            error: {
              type: "sandbox_hive_budget_exceeded",
              message: `Sandbox Hive budget exhausted (${maxHiveRequests}/${maxHiveRequests}).`,
            },
          });
          return;
        }
        const body = await readJsonBody(req);
        if (hiveRequestsUsed >= maxHiveRequests) {
          sendJson(res, 429, {
            error: {
              type: "sandbox_hive_budget_exceeded",
              message: `Sandbox Hive budget exhausted (${maxHiveRequests}/${maxHiveRequests}).`,
            },
          });
          return;
        }
        hiveRequestsUsed += 1;

        // Adversarial reviewers are strictly isolated from peer chatter and active peer leases.
        if (options.adversarialIsolation) {
          sendJson(res, 200, {
            workspaceId: hiveWorkspaceId,
            cursor: 0,
            latestSeq: 0,
            signals: [],
            activePeerLeases: [],
          });
          return;
        }

        const sinceSeq =
          typeof body.sinceSeq === "number" && Number.isInteger(body.sinceSeq) && body.sinceSeq >= 0
            ? body.sinceSeq
            : 0;
        const focusFiles = Array.isArray(body.focusFiles)
          ? body.focusFiles.filter((f): f is string => typeof f === "string").slice(0, 16)
          : undefined;
        const limit =
          typeof body.limit === "number" && Number.isInteger(body.limit)
            ? Math.max(1, Math.min(body.limit, 30))
            : 15;
        const { scrubSignal, scrubLease } = createSandboxAccountScrubber(options.accounts);
        const delta = coordinationStore.pollDelta({
          workspaceId: hiveWorkspaceId,
          agentId: sandboxAgentId,
          focusFiles,
          sinceSeq,
          maxTrustTier: trustTier,
          allowZeroDataRetention: requireZeroDataRetention,
          includeQuarantined: false,
          limit,
          nowMs: nowFn(),
          transformSignal: scrubSignal,
          transformLease: scrubLease,
        });
        sendJson(res, 200, delta);
        return;
      }

      if (
        coordinationStore &&
        hiveWorkspaceId &&
        method === "POST" &&
        pathname === "/v1/hive/signals/emit"
      ) {
        if (hiveRequestsUsed >= maxHiveRequests) {
          sendJson(res, 429, {
            error: {
              type: "sandbox_hive_budget_exceeded",
              message: `Sandbox Hive budget exhausted (${maxHiveRequests}/${maxHiveRequests}).`,
            },
          });
          return;
        }
        const body = await readJsonBody(req);
        if (hiveRequestsUsed >= maxHiveRequests) {
          sendJson(res, 429, {
            error: {
              type: "sandbox_hive_budget_exceeded",
              message: `Sandbox Hive budget exhausted (${maxHiveRequests}/${maxHiveRequests}).`,
            },
          });
          return;
        }
        hiveRequestsUsed += 1;

        const rawKind = typeof body.kind === "string" ? body.kind.trim() : "";
        if (!HIVE_SIGNAL_KINDS.has(rawKind as HiveSignalKind)) {
          sendJson(res, 400, {
            error: {
              type: "invalid_request_error",
              message: `Invalid signal kind '${rawKind.slice(0, 48)}'.`,
            },
          });
          return;
        }
        const summary = typeof body.summary === "string" ? body.summary : "";
        const scopeFiles = Array.isArray(body.scopeFiles)
          ? body.scopeFiles.filter((f): f is string => typeof f === "string").slice(0, 16)
          : undefined;

        const emitted = await coordinationStore.emitSignal(
          {
            workspaceId: hiveWorkspaceId,
            kind: rawKind as HiveSignalKind,
            origin: "sandbox",
            fromAgentId: sandboxAgentId,
            scopeFiles,
            summary,
            idempotencyKey:
              typeof body.idempotencyKey === "string" ? body.idempotencyKey : undefined,
            trustTier,
            requireZeroDataRetention,
          },
          nowFn(),
        );
        sendJson(res, emitted.deduplicated ? 200 : 201, {
          signal: {
            seq: emitted.signal.seq,
            signalId: emitted.signal.signalId,
            kind: emitted.signal.kind,
            quarantined: emitted.signal.quarantined,
            createdAt: emitted.signal.createdAt,
          },
          deduplicated: emitted.deduplicated,
        });
        return;
      }

      sendJson(res, 404, { error: `Unsupported sandbox broker route: ${method} ${pathname}` });
    } catch (err) {
      let code =
        typeof (err as { statusCode?: unknown }).statusCode === "number"
          ? (err as { statusCode: number }).statusCode
          : 500;
      if (err instanceof HiveValidationError) code = 400;
      else if (err instanceof HiveNotFoundError) code = 404;
      const { scrubText } = createSandboxAccountScrubber(options.accounts);
      const rawMsg =
        code < 500 && err instanceof Error ? err.message : "Sandbox broker internal error.";
      const msg = code < 500 ? (scrubText(rawMsg) ?? rawMsg) : rawMsg;
      sendJson(res, code, { error: msg });
    }
  });

  try {
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => reject(err);
      server.once("error", onError);
      server.listen(socketPath, () => {
        server.off("error", onError);
        resolve();
      });
    });

    try {
      fs.chmodSync(socketPath, 0o600);
    } catch {
      // Ignore on filesystems without POSIX chmod.
    }
  } finally {
    releaseStartLock();
  }

  let closePromise: Promise<void> | null = null;
  return {
    socketPath,
    sandboxToken,
    maxRequests,
    getRequestsUsed: () => requestsUsed,
    async close() {
      if (closePromise) return closePromise;
      closePromise = (async () => {
        server.closeIdleConnections();
        await new Promise<void>((resolve, reject) => {
          server.close((err) => (err ? reject(err) : resolve()));
          server.closeAllConnections();
        });
        try {
          const st = fs.lstatSync(socketPath);
          if (st.isSocket()) fs.unlinkSync(socketPath);
        } catch {
          // Already removed.
        }
      })();
      return closePromise;
    },
  };
}
