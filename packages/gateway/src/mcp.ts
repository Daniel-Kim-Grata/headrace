import path from "node:path";
import {
  type AccountRecord,
  type AuthBroker,
  type ComposedPlan,
  type HeadraceStore,
  type RadarReport,
  type RoutingPreset,
  type TaskClass,
  type TaskWeight,
  type TrustTier,
  WORKFLOW_PACKS,
  type WorkflowPackId,
  composeGoal,
  computeAccountSpilloverUrgency,
  routeTask,
  summarizePoolSpillover,
  summarizeStoreLedger,
} from "@headrace/core";

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface McpContext {
  accounts: AccountRecord[];
  authBroker: AuthBroker;
  store: HeadraceStore;
  headraceHome?: string;
  nowMs: number;
  getCachedRadar: (nowMs: number) => RadarReport;
  projectSafeAccount: (account: AccountRecord) => Record<string, unknown>;
}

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

class McpParamError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "McpParamError";
  }
}

export const HEADRACE_MCP_TOOLS: McpToolDefinition[] = [
  {
    name: "headrace_pool_status",
    description:
      "Return live AI subscription/API reservoir health, reset-window urgency ratios, and expiring spillover warnings.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "headrace_route_task",
    description:
      "Explain and simulate the optimal (account, model) selection for a task using reset-window urgency, benchmarks, and ZDR trust gates.",
    inputSchema: {
      type: "object",
      properties: {
        promptSummary: { type: "string", description: "Short summary of the task." },
        taskClass: { type: "string", enum: [...VALID_TASK_CLASSES] },
        preset: { type: "string", enum: [...VALID_PRESETS] },
        weight: { type: "string", enum: [...VALID_WEIGHTS] },
        trustTier: { type: "string", enum: [...VALID_TRUST_TIERS] },
        requireZeroDataRetention: { type: "boolean" },
        preferredModel: { type: "string" },
      },
      required: ["promptSummary"],
      additionalProperties: false,
    },
  },
  {
    name: "headrace_compose_goal",
    description:
      "Compile a benchmark-driven Auto-Composer multi-agent DAG with workload-matched sandbox tiers (T0-T5) and cross-family adversarial review.",
    inputSchema: {
      type: "object",
      properties: {
        goal: { type: "string", description: "Engineering, QA, or creative goal to decompose." },
        packId: { type: "string", enum: Object.keys(WORKFLOW_PACKS) },
        preset: { type: "string", enum: [...VALID_PRESETS] },
        trustTier: { type: "string", enum: [...VALID_TRUST_TIERS] },
        requireZeroDataRetention: { type: "boolean" },
      },
      required: ["goal"],
      additionalProperties: false,
    },
  },
  {
    name: "headrace_session_radar",
    description:
      "Scan recent local Claude Code and Codex session tails read-only for 429 burst/weekly stalls or auth_expired sessions and recommend expiring surplus handoffs.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "headrace_spillover_savings",
    description:
      "Summarize the Headrace Spillover-Rescue Savings Ledger (tokens drained from expiring windows and estimated avoided PAYG USD cost).",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
];

function jsonRpcError(id: unknown, code: number, message: string): Record<string, unknown> {
  return {
    jsonrpc: "2.0",
    id: id ?? null,
    error: { code, message },
  };
}

function jsonRpcResult(id: unknown, result: unknown): Record<string, unknown> {
  return {
    jsonrpc: "2.0",
    id: id ?? null,
    result,
  };
}

function parseOptionalEnum<T extends string>(
  raw: unknown,
  allowed: ReadonlySet<T>,
  field: string,
  fallback: T,
): T {
  if (raw === undefined) return fallback;
  if (typeof raw !== "string" || !allowed.has(raw as T)) {
    throw new McpParamError(`Invalid MCP parameter '${field}': '${String(raw)}'`);
  }
  return raw as T;
}

/**
 * Redacts absolute host paths from ComposedPlan sandbox specs before returning
 * over HTTP or MCP (e.g. replaces full `$HEADRACE_HOME/run/broker.sock` with basename).
 */
export function projectSafeComposedPlan(plan: ComposedPlan): ComposedPlan {
  return {
    ...plan,
    nodes: plan.nodes.map((node) => ({
      ...node,
      sandbox: {
        ...node.sandbox,
        proxySocketPath: node.sandbox.proxySocketPath
          ? path.basename(node.sandbox.proxySocketPath)
          : node.sandbox.proxySocketPath,
      },
    })),
  };
}

/**
 * MCP protocol revisions this server implements, newest first. Only 2025-06-18 is listed:
 * 2025-03-26 also requires JSON-RPC batches and 2024-11-05 used the older HTTP+SSE transport,
 * neither of which this endpoint provides.
 */
export const SUPPORTED_MCP_PROTOCOL_VERSIONS: readonly string[] = ["2025-06-18"];

/**
 * Handles a single JSON-RPC 2.0 Streamable-HTTP MCP request (`initialize`,
 * notifications, `ping`, `tools/list`, `tools/call`).
 */
export function handleMcpJsonRpcRequest(
  body: Record<string, unknown>,
  ctx: McpContext,
): { statusCode: number; response: Record<string, unknown> | null } {
  const hasId = Object.hasOwn(body, "id");
  const rawId = hasId ? body.id : undefined;
  const method = body.method;

  // JSON-RPC 2.0 §4: an id is a string, a number, or null; never an object or array.
  if (
    hasId &&
    rawId !== null &&
    typeof rawId !== "string" &&
    !(typeof rawId === "number" && Number.isFinite(rawId))
  ) {
    return {
      statusCode: 400,
      response: jsonRpcError(null, -32600, "Invalid JSON-RPC 2.0 request id."),
    };
  }
  const id = rawId;

  // A client's JSON-RPC *response* (result/error, no method) is accepted without a reply.
  if (
    body.jsonrpc === "2.0" &&
    method === undefined &&
    (Object.hasOwn(body, "result") || Object.hasOwn(body, "error"))
  ) {
    return { statusCode: 202, response: null };
  }

  if (body.jsonrpc !== "2.0" || typeof method !== "string" || !method.trim()) {
    return {
      statusCode: 400,
      response: jsonRpcError(id, -32600, "Invalid JSON-RPC 2.0 request."),
    };
  }

  // Per JSON-RPC 2.0 §4.1 and MCP Streamable HTTP: any valid message without an `id`
  // is a notification and MUST NOT produce a JSON-RPC response body (HTTP 202 empty).
  if (!hasId) {
    return { statusCode: 202, response: null };
  }

  if (method === "ping") {
    return { statusCode: 200, response: jsonRpcResult(id, {}) };
  }

  if (method === "initialize") {
    const params =
      body.params && typeof body.params === "object" && !Array.isArray(body.params)
        ? (body.params as { protocolVersion?: unknown })
        : {};
    // Echo the client's version when we support it, otherwise offer our latest (MCP lifecycle).
    const protocolVersion =
      typeof params.protocolVersion === "string" &&
      SUPPORTED_MCP_PROTOCOL_VERSIONS.includes(params.protocolVersion)
        ? params.protocolVersion
        : SUPPORTED_MCP_PROTOCOL_VERSIONS[0];
    return {
      statusCode: 200,
      response: jsonRpcResult(id, {
        protocolVersion,
        capabilities: {
          tools: {},
        },
        serverInfo: {
          name: "headrace",
          version: "0.3.0",
        },
      }),
    };
  }

  if (method === "tools/list") {
    return {
      statusCode: 200,
      response: jsonRpcResult(id, { tools: HEADRACE_MCP_TOOLS }),
    };
  }

  if (method === "tools/call") {
    if (!body.params || typeof body.params !== "object" || Array.isArray(body.params)) {
      return {
        statusCode: 200,
        response: jsonRpcError(id, -32602, "Method 'tools/call' requires an object 'params'."),
      };
    }
    const params = body.params as Record<string, unknown>;
    if (typeof params.name !== "string" || !params.name.trim()) {
      return {
        statusCode: 200,
        response: jsonRpcError(
          id,
          -32602,
          "Method 'tools/call' requires non-empty string 'params.name'.",
        ),
      };
    }
    if (
      params.arguments !== undefined &&
      (!params.arguments || typeof params.arguments !== "object" || Array.isArray(params.arguments))
    ) {
      return {
        statusCode: 200,
        response: jsonRpcError(id, -32602, "Parameter 'params.arguments' must be a JSON object."),
      };
    }

    const toolName = params.name;
    const args = (params.arguments as Record<string, unknown> | undefined) ?? {};

    try {
      ctx.authBroker.reconcileClock(ctx.accounts, ctx.nowMs);
      let payload: unknown;

      if (toolName === "headrace_pool_status") {
        payload = {
          summary: summarizePoolSpillover(ctx.accounts, ctx.nowMs),
          accounts: ctx.accounts.map((account) => {
            const spillover = computeAccountSpilloverUrgency(account, ctx.nowMs);
            return {
              account: ctx.projectSafeAccount(account),
              spilloverUrgency: spillover.score,
              windowUrgencies: spillover.metrics,
            };
          }),
        };
      } else if (toolName === "headrace_route_task") {
        const promptSummary =
          typeof args.promptSummary === "string" ? args.promptSummary.trim() : "";
        if (!promptSummary) {
          throw new McpParamError(
            "Tool 'headrace_route_task' requires non-empty string 'promptSummary'.",
          );
        }
        if (args.preferredModel !== undefined && typeof args.preferredModel !== "string") {
          throw new McpParamError("MCP parameter 'preferredModel' must be a string.");
        }
        const taskClass = parseOptionalEnum(
          args.taskClass,
          VALID_TASK_CLASSES,
          "taskClass",
          "backend_implementation",
        );
        const preset = parseOptionalEnum(args.preset, VALID_PRESETS, "preset", "balanced");
        const weight = parseOptionalEnum(args.weight, VALID_WEIGHTS, "weight", "medium");
        const trustTier = parseOptionalEnum(
          args.trustTier,
          VALID_TRUST_TIERS,
          "trustTier",
          "private",
        );
        if (
          args.requireZeroDataRetention !== undefined &&
          typeof args.requireZeroDataRetention !== "boolean"
        ) {
          throw new McpParamError("MCP parameter 'requireZeroDataRetention' must be a boolean.");
        }
        payload = routeTask(
          ctx.accounts,
          {
            promptSummary,
            taskClass,
            preset,
            weight,
            trustTier,
            requireZeroDataRetention: args.requireZeroDataRetention as boolean | undefined,
            preferredModel:
              typeof args.preferredModel === "string" && args.preferredModel !== "auto"
                ? args.preferredModel
                : undefined,
          },
          {
            nowMs: ctx.nowMs,
            observations: ctx.store.loadObservations(),
            providerHealthMultipliers: ctx.authBroker.getProviderHealthMultipliers(ctx.nowMs),
          },
        );
      } else if (toolName === "headrace_compose_goal") {
        const goal = typeof args.goal === "string" ? args.goal.trim() : "";
        if (!goal) {
          throw new McpParamError("Tool 'headrace_compose_goal' requires non-empty string 'goal'.");
        }
        let packId: WorkflowPackId | undefined;
        if (args.packId !== undefined) {
          if (typeof args.packId !== "string" || !Object.hasOwn(WORKFLOW_PACKS, args.packId)) {
            throw new McpParamError(`Unknown workflow pack '${String(args.packId)}'.`);
          }
          packId = args.packId as WorkflowPackId;
        }
        const preset =
          args.preset !== undefined
            ? parseOptionalEnum(args.preset, VALID_PRESETS, "preset", "balanced")
            : undefined;
        const trustTier =
          args.trustTier !== undefined
            ? parseOptionalEnum(args.trustTier, VALID_TRUST_TIERS, "trustTier", "private")
            : undefined;
        if (
          args.requireZeroDataRetention !== undefined &&
          typeof args.requireZeroDataRetention !== "boolean"
        ) {
          throw new McpParamError("MCP parameter 'requireZeroDataRetention' must be a boolean.");
        }
        const plan = composeGoal(goal, ctx.accounts, {
          nowMs: ctx.nowMs,
          packId,
          preset,
          trustTier,
          requireZeroDataRetention: args.requireZeroDataRetention as boolean | undefined,
          headraceHome: ctx.headraceHome,
          observations: ctx.store.loadObservations(),
          providerHealthMultipliers: ctx.authBroker.getProviderHealthMultipliers(ctx.nowMs),
        });
        payload = projectSafeComposedPlan(plan);
      } else if (toolName === "headrace_session_radar") {
        const report = ctx.getCachedRadar(ctx.nowMs);
        payload = {
          scannedAt: report.scannedAt,
          scannedFiles: report.scannedFiles,
          stalledSessions: report.stalledSessions.map((s) => ({
            ...s,
            cwd: s.cwd ? path.basename(s.cwd) : undefined,
          })),
        };
      } else if (toolName === "headrace_spillover_savings") {
        payload = summarizeStoreLedger(ctx.store, ctx.nowMs);
      } else {
        return {
          statusCode: 200,
          response: jsonRpcError(id, -32602, `Unknown Headrace MCP tool '${toolName}'.`),
        };
      }

      return {
        statusCode: 200,
        response: jsonRpcResult(id, {
          content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
          structuredContent: payload,
        }),
      };
    } catch (err) {
      if (err instanceof McpParamError) {
        return {
          statusCode: 200,
          response: jsonRpcError(id, -32602, err.message),
        };
      }
      return {
        statusCode: 200,
        response: jsonRpcError(id, -32603, "Internal server error."),
      };
    }
  }

  return {
    statusCode: 200,
    response: jsonRpcError(id, -32601, `Unsupported MCP method '${method}'.`),
  };
}
