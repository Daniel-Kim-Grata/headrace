import type { AccountRecord, AuthErrorSignal, QuotaSnapshot } from "@headrace/core";

export interface CompletionMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
}

export interface CompletionRequest {
  model: string;
  messages: CompletionMessage[];
  temperature?: number;
  maxTokens?: number;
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
}

export interface ProviderAdapter {
  readonly name: string;
  supports(account: AccountRecord): boolean;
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
