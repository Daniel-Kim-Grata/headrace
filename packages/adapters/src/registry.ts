import { type AccountRecord, redactPotentialSecrets } from "@headrace/core";
import { AgyCliAdapter } from "./agyCli.js";
import { AnthropicCompatAdapter } from "./anthropicCompat.js";
import { ClaudeCliAdapter } from "./claudeCli.js";
import { CodexCliAdapter } from "./codexCli.js";
import { GeminiCliAdapter } from "./geminiCli.js";
import { MockProviderAdapter } from "./mock.js";
import { OllamaAdapter } from "./ollamaAdapter.js";
import { OpenAICompatibleAdapter } from "./openaiCompat.js";
import type {
  AdapterExecutionResult,
  CompletionRequest,
  CompletionStreamCallbacks,
  ProviderAdapter,
  QuotaProbeResult,
  ResponseFormat,
} from "./types.js";

export interface AdapterRegistryOptions {
  headraceHome?: string;
}

/** Providers and CLIs can print a key in an error, and callers save and show these messages. */
function withoutSecrets(result: AdapterExecutionResult): AdapterExecutionResult {
  if (result.ok) return result;
  const message = redactPotentialSecrets(result.error.message);
  return { ok: false, error: { ...result.error, message } };
}

export class AdapterRegistry {
  private readonly adapters: ProviderAdapter[];

  constructor(adapters?: ProviderAdapter[], options: AdapterRegistryOptions = {}) {
    this.adapters = adapters ?? [
      new AnthropicCompatAdapter({ headraceHome: options.headraceHome }),
      new OpenAICompatibleAdapter({ headraceHome: options.headraceHome }),
      new OllamaAdapter({ headraceHome: options.headraceHome }),
      new CodexCliAdapter({ headraceHome: options.headraceHome }),
      new ClaudeCliAdapter({ headraceHome: options.headraceHome }),
      new GeminiCliAdapter({ headraceHome: options.headraceHome }),
      new AgyCliAdapter({ headraceHome: options.headraceHome }),
      new MockProviderAdapter(),
    ];
  }

  resolve(account: AccountRecord): ProviderAdapter {
    for (const adapter of this.adapters) {
      if (adapter.supports(account)) {
        return adapter;
      }
    }
    throw new Error(`No provider adapter available for account '${account.id}'.`);
  }

  /** False as well for an account that no adapter handles. */
  supportsClientTools(account: AccountRecord): boolean {
    const adapter = this.adapters.find((a) => a.supports(account));
    return adapter?.supportsClientTools?.(account) === true;
  }

  /** False as well for an account that no adapter handles or whose adapter ignores `responseFormat`. */
  supportsResponseFormat(account: AccountRecord, format: ResponseFormat): boolean {
    const adapter = this.adapters.find((a) => a.supports(account));
    return adapter?.supportsResponseFormat?.(account, format) === true;
  }

  async complete(
    account: AccountRecord,
    request: CompletionRequest,
    signal?: AbortSignal,
  ): Promise<AdapterExecutionResult> {
    const adapter = this.resolve(account);
    return withoutSecrets(await adapter.complete(account, request, signal));
  }

  async completeStream(
    account: AccountRecord,
    request: CompletionRequest,
    callbacks: CompletionStreamCallbacks,
    signal?: AbortSignal,
  ): Promise<AdapterExecutionResult> {
    const adapter = this.resolve(account);
    if (adapter.completeStream) {
      return withoutSecrets(await adapter.completeStream(account, request, callbacks, signal));
    }
    const result = withoutSecrets(await adapter.complete(account, request, signal));
    if (result.ok) {
      callbacks.onStart?.({ id: result.response.id, model: result.response.model });
      if (result.response.content) {
        callbacks.onDelta(result.response.content);
      }
      result.response.toolCalls?.forEach((call, index) => {
        callbacks.onToolCallDelta?.({ index, ...call });
      });
      callbacks.onDone?.(result.response);
    }
    return result;
  }

  async probeQuota(account: AccountRecord, timeoutMs?: number): Promise<QuotaProbeResult> {
    const adapter = this.resolve(account);
    if (!adapter.probeQuota) {
      return {
        ok: false,
        error: `Adapter '${adapter.name}' does not expose a zero-burn quota probe.`,
      };
    }
    const probe = await adapter.probeQuota(account, timeoutMs);
    return probe.ok ? probe : { ...probe, error: redactPotentialSecrets(probe.error) };
  }
}
