import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import {
  type AdapterExecutionResult,
  AdapterRegistry,
  type CompletionMessage,
} from "@headrace/adapters";
import {
  type AccountRecord,
  AuthBroker,
  HeadraceStore,
  type RoutingPreset,
  type RoutingRequest,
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
import { renderDashboardHtml } from "./dashboard.js";

const MAX_BODY_BYTES = 1024 * 1024; // 1 MiB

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

export interface GatewayOptions {
  host?: string;
  port?: number;
  headraceHome?: string;
  accounts?: AccountRecord[];
  adapters?: AdapterRegistry;
  authBroker?: AuthBroker;
  /** Optional deterministic clock provider for tests. */
  nowMs?: () => number;
}

export interface RunningGateway {
  server: http.Server;
  url: string;
  port: number;
  host: string;
  accounts: AccountRecord[];
  authBroker: AuthBroker;
  close(): Promise<void>;
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;

  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_BODY_BYTES) {
      throw Object.assign(new Error("Request body exceeds 1 MiB limit."), { statusCode: 413 });
    }
    chunks.push(buf);
  }

  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};

  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Expected JSON object payload.");
    }
    return parsed as Record<string, unknown>;
  } catch (err) {
    throw Object.assign(
      new Error(`Invalid JSON body: ${err instanceof Error ? err.message : String(err)}`),
      { statusCode: 400 },
    );
  }
}

function sendJson(
  res: ServerResponse,
  statusCode: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    "cache-control": "no-store",
    ...extraHeaders,
  });
  res.end(payload);
}

function inferTaskClassFromMessages(messages: CompletionMessage[]): TaskClass {
  const joined = messages
    .map((m) => m.content)
    .join(" ")
    .toLowerCase();
  if (joined.includes("review") && (joined.includes("diff") || joined.includes("security"))) {
    return "adversarial_code_review";
  }
  if (joined.includes("playwright") || joined.includes("browser") || joined.includes("e2e")) {
    return "browser_e2e_qa";
  }
  if (joined.includes("ios") || joined.includes("android") || joined.includes("simulator")) {
    return "mobile_qa";
  }
  if (joined.includes("video") || joined.includes("audio") || joined.includes("frame")) {
    return "multimodal_creative_review";
  }
  if (joined.includes("css") || joined.includes("react") || joined.includes("frontend")) {
    return "frontend_ui_design";
  }
  if (joined.includes("architect") || joined.includes("rfc") || joined.includes("design doc")) {
    return "architecture_planning";
  }
  return "backend_implementation";
}

function sanitizeHeaderValue(value: string): string {
  return value.replace(/[\r\n]+/g, " ").slice(0, 240);
}

/**
 * Starts the local-first Headrace OpenAI-compatible HTTP gateway and Control Plane.
 * Binds strictly to 127.0.0.1 by default so the local control plane is never exposed on LAN.
 */
export async function startGateway(options: GatewayOptions = {}): Promise<RunningGateway> {
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 7842;
  const store = new HeadraceStore(options.headraceHome);
  const nowFn = options.nowMs ?? (() => Date.now());
  const authBroker = options.authBroker ?? new AuthBroker();
  const adapters = options.adapters ?? new AdapterRegistry();

  const loaded = options.accounts ?? store.loadPool();
  const accounts: AccountRecord[] = loaded.length > 0 ? loaded : createDemoPool(nowFn());
  const stickySessions = new Map<string, string>();

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", `http://${host}:${port}`);
      const method = (req.method ?? "GET").toUpperCase();
      const nowMs = nowFn();

      if (method === "GET" && url.pathname === "/") {
        const html = renderDashboardHtml();
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "content-length": Buffer.byteLength(html),
          "x-content-type-options": "nosniff",
        });
        res.end(html);
        return;
      }

      if (method === "GET" && url.pathname === "/health") {
        authBroker.reconcileClock(accounts, nowMs);
        sendJson(res, 200, {
          status: "ok",
          service: "headrace-gateway",
          accounts: accounts.length,
          summary: summarizePoolSpillover(accounts, nowMs),
        });
        return;
      }

      if (method === "GET" && url.pathname === "/v1/models") {
        authBroker.reconcileClock(accounts, nowMs);
        const modelIds = new Set<string>(["auto"]);
        for (const acc of accounts) {
          const unsupported = new Set(acc.unsupportedModels ?? []);
          for (const m of acc.models) {
            if (!unsupported.has(m)) modelIds.add(m);
          }
        }
        sendJson(res, 200, {
          object: "list",
          data: [...modelIds].map((id) => ({
            id,
            object: "model",
            owned_by: id === "auto" ? "headrace" : "pooled-provider",
          })),
        });
        return;
      }

      if (method === "GET" && url.pathname === "/api/pool/status") {
        const transitions = authBroker.reconcileClock(accounts, nowMs);
        const enriched = accounts.map((account) => {
          const spillover = computeAccountSpilloverUrgency(account, nowMs);
          return {
            account: {
              ...account,
              // Never expose vaultDir or apiKey details beyond safe metadata
              vaultDir: account.vaultDir ? "[isolated-vault]" : undefined,
            },
            spilloverUrgency: spillover.score,
            windowUrgencies: spillover.metrics,
          };
        });
        sendJson(res, 200, {
          transitions,
          summary: summarizePoolSpillover(accounts, nowMs),
          providerHealthMultipliers: authBroker.getProviderHealthMultipliers(nowMs),
          accounts: enriched,
        });
        return;
      }

      if (method === "GET" && url.pathname === "/api/workflows") {
        sendJson(res, 200, { packs: listWorkflowPacks() });
        return;
      }

      if (method === "GET" && url.pathname === "/api/sandboxes/probe") {
        const caps = await probeHostCapabilities();
        sendJson(res, 200, caps);
        return;
      }

      if (method === "GET" && url.pathname === "/api/audit") {
        const limit = Number(url.searchParams.get("limit") ?? "50");
        sendJson(res, 200, {
          entries: store.readRecentAudit(Number.isFinite(limit) ? Math.min(limit, 200) : 50),
        });
        return;
      }

      if (method === "POST" && url.pathname === "/api/route/explain") {
        const body = await readJsonBody(req);
        authBroker.reconcileClock(accounts, nowMs);

        const taskClass =
          typeof body.taskClass === "string" && VALID_TASK_CLASSES.has(body.taskClass as TaskClass)
            ? (body.taskClass as TaskClass)
            : "backend_implementation";
        const preset =
          typeof body.preset === "string" && VALID_PRESETS.has(body.preset as RoutingPreset)
            ? (body.preset as RoutingPreset)
            : "balanced";
        const weight =
          typeof body.weight === "string" && VALID_WEIGHTS.has(body.weight as TaskWeight)
            ? (body.weight as TaskWeight)
            : "medium";
        const trustTier =
          typeof body.trustTier === "string" && VALID_TRUST_TIERS.has(body.trustTier as TrustTier)
            ? (body.trustTier as TrustTier)
            : "private";

        const routingRequest: RoutingRequest = {
          promptSummary:
            typeof body.promptSummary === "string" ? body.promptSummary : "Route simulation",
          taskClass,
          preset,
          weight,
          trustTier,
          preferredModel:
            typeof body.preferredModel === "string" && body.preferredModel !== "auto"
              ? body.preferredModel
              : undefined,
          requireModel: body.requireModel === true,
          requireZeroDataRetention: body.requireZeroDataRetention === true,
        };

        const decision = routeTask(accounts, routingRequest, {
          nowMs,
          observations: store.loadObservations(),
          providerHealthMultipliers: authBroker.getProviderHealthMultipliers(nowMs),
        });
        sendJson(res, 200, decision);
        return;
      }

      if (method === "POST" && url.pathname === "/api/compose") {
        const body = await readJsonBody(req);
        const goal = typeof body.goal === "string" ? body.goal.trim() : "";
        if (!goal) {
          sendJson(res, 400, { error: "Field 'goal' is required." });
          return;
        }
        const packId =
          typeof body.packId === "string" && body.packId in WORKFLOW_PACKS
            ? (body.packId as WorkflowPackId)
            : undefined;
        const preset =
          typeof body.preset === "string" && VALID_PRESETS.has(body.preset as RoutingPreset)
            ? (body.preset as RoutingPreset)
            : undefined;
        const trustTier =
          typeof body.trustTier === "string" && VALID_TRUST_TIERS.has(body.trustTier as TrustTier)
            ? (body.trustTier as TrustTier)
            : undefined;

        authBroker.reconcileClock(accounts, nowMs);
        const plan = composeGoal(goal, accounts, {
          nowMs,
          packId,
          preset,
          trustTier,
          requireZeroDataRetention: body.requireZeroDataRetention === true,
          headraceHome: options.headraceHome,
          observations: store.loadObservations(),
          providerHealthMultipliers: authBroker.getProviderHealthMultipliers(nowMs),
        });
        sendJson(res, 200, plan);
        return;
      }

      if (method === "POST" && url.pathname === "/v1/chat/completions") {
        const body = await readJsonBody(req);
        const rawMessages = Array.isArray(body.messages) ? body.messages : [];
        const messages: CompletionMessage[] = rawMessages
          .filter(
            (m): m is { role: CompletionMessage["role"]; content: string } =>
              Boolean(m) &&
              typeof m === "object" &&
              typeof (m as { role?: unknown }).role === "string" &&
              typeof (m as { content?: unknown }).content === "string",
          )
          .map((m) => ({ role: m.role, content: m.content }));

        if (messages.length === 0) {
          sendJson(res, 400, {
            error: {
              message: "Field 'messages' must contain at least one message.",
              type: "invalid_request_error",
            },
          });
          return;
        }

        const headerTaskClass = req.headers["x-headrace-task-class"];
        const taskClass: TaskClass =
          typeof headerTaskClass === "string" &&
          VALID_TASK_CLASSES.has(headerTaskClass as TaskClass)
            ? (headerTaskClass as TaskClass)
            : inferTaskClassFromMessages(messages);

        const headerPreset = req.headers["x-headrace-preset"];
        const preset: RoutingPreset =
          typeof headerPreset === "string" && VALID_PRESETS.has(headerPreset as RoutingPreset)
            ? (headerPreset as RoutingPreset)
            : "balanced";

        const headerWeight = req.headers["x-headrace-weight"];
        const weight: TaskWeight =
          typeof headerWeight === "string" && VALID_WEIGHTS.has(headerWeight as TaskWeight)
            ? (headerWeight as TaskWeight)
            : "medium";

        const headerTrust = req.headers["x-headrace-trust-tier"];
        const trustTier: TrustTier =
          typeof headerTrust === "string" && VALID_TRUST_TIERS.has(headerTrust as TrustTier)
            ? (headerTrust as TrustTier)
            : "private";

        const sessionId =
          typeof req.headers["x-headrace-session-id"] === "string"
            ? req.headers["x-headrace-session-id"]
            : undefined;
        const requestedModel =
          typeof body.model === "string" && body.model !== "auto" ? body.model : undefined;
        const requireModel = req.headers["x-headrace-require-model"] === "true";

        const attemptedAccounts: string[] = [];
        const maxAttempts = Math.max(1, Math.min(accounts.length, 5));
        let lastErrorMessage = "No eligible account available in pool.";

        for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
          const tickNow = nowFn();
          authBroker.reconcileClock(accounts, tickNow);

          const decision = routeTask(
            accounts,
            {
              promptSummary: messages[messages.length - 1]?.content.slice(0, 120) ?? "",
              taskClass,
              preset,
              weight,
              trustTier,
              preferredModel: requestedModel,
              requireModel,
              sessionId,
              stickyAccountId: sessionId ? stickySessions.get(sessionId) : undefined,
              excludeAccountIds: attemptedAccounts,
            },
            {
              nowMs: tickNow,
              observations: store.loadObservations(),
              providerHealthMultipliers: authBroker.getProviderHealthMultipliers(tickNow),
            },
          );

          if (!decision.selected) {
            lastErrorMessage = decision.explanation;
            break;
          }

          const selected = decision.selected;
          const account = accounts.find((a) => a.id === selected.accountId);
          if (!account) break;

          attemptedAccounts.push(account.id);
          account.activeTasks += 1;
          let result: AdapterExecutionResult;
          try {
            result = await adapters.complete(account, {
              model: selected.modelId,
              messages,
              temperature: typeof body.temperature === "number" ? body.temperature : undefined,
              maxTokens: typeof body.max_tokens === "number" ? body.max_tokens : undefined,
            });
          } finally {
            account.activeTasks = Math.max(0, account.activeTasks - 1);
          }

          if (result.ok) {
            authBroker.recordSuccess(account);
            if (result.response.updatedQuota) {
              account.quota = result.response.updatedQuota;
            }
            if (sessionId) {
              stickySessions.set(sessionId, account.id);
            }
            store.appendAudit({
              timestamp: new Date(tickNow).toISOString(),
              kind: "route",
              summary: decision.explanation,
              payload: {
                accountId: account.id,
                modelId: selected.modelId,
                attempt,
                taskClass,
                score: selected.breakdown.totalScore,
              },
            });

            sendJson(
              res,
              200,
              {
                id: result.response.id,
                object: "chat.completion",
                created: Math.floor(tickNow / 1000),
                model: result.response.model,
                choices: [
                  {
                    index: 0,
                    message: {
                      role: "assistant",
                      content: result.response.content,
                    },
                    finish_reason: result.response.finishReason,
                  },
                ],
                usage: {
                  prompt_tokens: result.response.usage.promptTokens,
                  completion_tokens: result.response.usage.completionTokens,
                  total_tokens: result.response.usage.totalTokens,
                },
                headrace: {
                  accountId: account.id,
                  accountLabel: account.label,
                  provider: account.provider,
                  modelId: selected.modelId,
                  attempts: attempt,
                  score: selected.breakdown,
                  explanation: decision.explanation,
                },
              },
              {
                "x-headrace-account": sanitizeHeaderValue(account.id),
                "x-headrace-model": sanitizeHeaderValue(selected.modelId),
                "x-headrace-attempts": String(attempt),
                "x-headrace-score": selected.breakdown.totalScore.toFixed(3),
                "x-headrace-reason": sanitizeHeaderValue(decision.explanation),
              },
            );
            return;
          }

          const failover = authBroker.recordError(account, result.error, tickNow);
          lastErrorMessage = failover.summary;
          store.appendAudit({
            timestamp: new Date(tickNow).toISOString(),
            kind: "failover",
            summary: failover.summary,
            payload: {
              accountId: account.id,
              errorClass: failover.errorClass,
              action: failover.action,
              attempt,
            },
          });

          if (failover.action === "compact_or_fail_fast") {
            sendJson(res, 400, {
              error: {
                message: result.error.message,
                type: "invalid_request_error",
                headrace_action: failover.action,
              },
            });
            return;
          }
        }

        sendJson(res, 503, {
          error: {
            message: `Headrace exhausted all eligible accounts (${attemptedAccounts.length} tried): ${lastErrorMessage}`,
            type: "pool_exhausted",
            attempted_accounts: attemptedAccounts,
          },
        });
        return;
      }

      sendJson(res, 404, { error: `Not found: ${method} ${url.pathname}` });
    } catch (err) {
      const statusCode =
        typeof (err as { statusCode?: unknown }).statusCode === "number"
          ? (err as { statusCode: number }).statusCode
          : 500;
      const message = err instanceof Error ? err.message : String(err);
      sendJson(res, statusCode, { error: message });
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve());
  });

  const addr = server.address() as AddressInfo;
  const actualPort = addr.port;
  const baseUrl = `http://${host}:${actualPort}`;

  return {
    server,
    url: baseUrl,
    port: actualPort,
    host,
    accounts,
    authBroker,
    async close() {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}
