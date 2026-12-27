import type { AccountRecord, AuthErrorSignal, QuotaSnapshot } from "@headrace/core";

/** A tool the client runs itself, described to the model. */
export interface ToolDefinition {
  name: string;
  description?: string;
  /** JSON Schema of the arguments. */
  parameters?: Record<string, unknown>;
  strict?: boolean;
}

export type ToolChoice = "auto" | "none" | "required" | { name: string };

export interface ToolCall {
  id: string;
  name: string;
  /** JSON text exactly as the model wrote it, which may not be valid. */
  arguments: string;
}

/** A streamed piece of one tool call. The first piece for an index has the id and the name. */
export interface ToolCallDelta {
  index: number;
  id?: string;
  name?: string;
  arguments?: string;
}

export type ResponseFormat =
  | { type: "json_object" }
  | { type: "json_schema"; json_schema: Record<string, unknown> };

export interface CompletionMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  /** Tools an `assistant` message asked for. */
  toolCalls?: ToolCall[];
  /** The call that a `tool` message answers. */
  toolCallId?: string;
}

export interface CompletionRequest {
  model: string;
  messages: CompletionMessage[];
  temperature?: number;
  maxTokens?: number;
  /** Send these only to an adapter whose `supportsClientTools` accepts the account. */
  tools?: ToolDefinition[];
  toolChoice?: ToolChoice;
  parallelToolCalls?: boolean;
  responseFormat?: ResponseFormat;
}

export interface CompletionUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

export interface CompletionResponse {
  id: string;
  model: string;
  content: string;
  finishReason: "stop" | "length" | "tool_calls";
  toolCalls?: ToolCall[];
  usage: CompletionUsage;
  updatedQuota?: QuotaSnapshot;
}

export type AdapterExecutionResult =
  | { ok: true; response: CompletionResponse }
  | { ok: false; error: AuthErrorSignal };

export type QuotaProbeResult = { ok: true; quota: QuotaSnapshot } | { ok: false; error: string };

export interface CompletionStreamCallbacks {
  /** Invoked once upstream headers/first event confirm a stream is starting (failover boundary). */
  onStart?: (meta: { id: string; model: string }) => void;
  /** Invoked for each incremental text delta. */
  onDelta: (delta: string) => void;
  /** Invoked for each piece of a tool call. */
  onToolCallDelta?: (delta: ToolCallDelta) => void;
}

export interface ProviderAdapter {
  readonly name: string;
  supports(account: AccountRecord): boolean;
  /**
   * Whether tool definitions and response formats reach the model and tool calls come back.
   * Left out by adapters that only exchange text, such as the command line ones.
   */
  supportsClientTools?(account: AccountRecord): boolean;
  complete(
    account: AccountRecord,
    request: CompletionRequest,
    signal?: AbortSignal,
  ): Promise<AdapterExecutionResult>;
  completeStream?(
    account: AccountRecord,
    request: CompletionRequest,
    callbacks: CompletionStreamCallbacks,
    signal?: AbortSignal,
  ): Promise<AdapterExecutionResult>;
  probeQuota?(account: AccountRecord, timeoutMs?: number): Promise<QuotaProbeResult>;
}
