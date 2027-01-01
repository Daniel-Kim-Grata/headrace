import type { AccountRecord, AuthErrorSignal, EffortLevel, QuotaSnapshot } from "@headrace/core";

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

export interface ImagePart {
  type: "image";
  /** An `https:` address, or the image itself as a `data:image/...;base64,` one. */
  url: string;
  detail?: string;
  /** Came out of a tool, so the user did not send it with the message it is in. */
  fromTool?: boolean;
}

export type ContentPart = { type: "text"; text: string } | ImagePart;

export interface CompletionMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  /** A `user` message with images: everything the model gets, in order. `content` has no images. */
  parts?: ContentPart[];
  /** Tools an `assistant` message asked for. */
  toolCalls?: ToolCall[];
  /** The call that a `tool` message answers. */
  toolCallId?: string;
}

export type CompletionThinkingConfig =
  | { type: "enabled"; budgetTokens: number }
  | { type: "disabled" }
  | { type: "adaptive" };

export interface CompletionRequest {
  model: string;
  /** Send `parts` only to an adapter whose `supportsClientTools` accepts the account. */
  messages: CompletionMessage[];
  /**
   * The messages may have system messages in the middle or user messages in a row, which the chat
   * templates of many open models refuse. An adapter reshapes them for servers other than OpenAI's.
   */
  looseOrder?: boolean;
  temperature?: number;
  topP?: number;
  maxTokens?: number;
  stopSequences?: string[];
  thinking?: CompletionThinkingConfig;
  /** Optional reasoning effort level for CLIs/adapters supporting effort controls. */
  effort?: EffortLevel;
  /** Send these only to an adapter whose `supportsClientTools` accepts the account. */
  tools?: ToolDefinition[];
  toolChoice?: ToolChoice;
  parallelToolCalls?: boolean;
  /** Send this only to an adapter whose `supportsResponseFormat` accepts the account and format. */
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
  stopSequence?: string;
  toolCalls?: ToolCall[];
  usage: CompletionUsage;
  updatedQuota?: QuotaSnapshot;
}

export type AdapterErrorSignal = AuthErrorSignal & {
  /** Optional quota pool identifier (e.g. "gemini" or "3p") when distinguishable on dual-pool providers. */
  poolId?: string;
};

export type AdapterExecutionResult =
  | { ok: true; response: CompletionResponse }
  | { ok: false; error: AdapterErrorSignal };

export type QuotaProbeResult =
  | {
      ok: true;
      quota: QuotaSnapshot;
      /** Optional token/login expiry timestamp extracted from zero-burn auth probes (ISO-8601). */
      tokenExpiresAt?: string;
      /** Optional discovered installed models (e.g. Ollama `/api/tags`). */
      models?: string[];
      /** Optional currently loaded models (e.g. Ollama `/api/ps`). */
      loadedModels?: string[];
    }
  | { ok: false; error: string };

export interface CompletionStreamCallbacks {
  /** Invoked once upstream headers/first event confirm a stream is starting (failover boundary). */
  onStart?: (meta: { id: string; model: string }) => void;
  /** Invoked for each incremental text delta. */
  onDelta: (delta: string) => void;
  /** Invoked for each piece of a tool call. */
  onToolCallDelta?: (delta: ToolCallDelta) => void;
  /** Invoked once the stream completes cleanly with the finalized completion response. */
  onDone?: (response: CompletionResponse) => void;
}

export interface ProviderAdapter {
  readonly name: string;
  supports(account: AccountRecord): boolean;
  /**
   * Whether tool definitions and images reach the model and tool calls come back.
   * Left out by adapters that only exchange text, such as the command line ones.
   */
  supportsClientTools?(account: AccountRecord): boolean;
  /**
   * Whether structured response formats (`response_format` / `text.format`) are forwarded to the
   * model. Left out by adapters that ignore `responseFormat`.
   */
  supportsResponseFormat?(account: AccountRecord, format: ResponseFormat): boolean;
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
