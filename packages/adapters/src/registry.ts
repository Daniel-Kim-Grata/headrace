import type { AccountRecord } from "@headrace/core";
import { ClaudeCliAdapter } from "./claudeCli.js";
import { CodexCliAdapter } from "./codexCli.js";
import { GeminiCliAdapter } from "./geminiCli.js";
import { MockProviderAdapter } from "./mock.js";
import { OpenAICompatibleAdapter } from "./openaiCompat.js";
import type {
  AdapterExecutionResult,
  CompletionRequest,
  ProviderAdapter,
  QuotaProbeResult,
} from "./types.js";

export interface AdapterRegistryOptions {
  headraceHome?: string;
}

export class AdapterRegistry {
  private readonly adapters: ProviderAdapter[];

  constructor(adapters?: ProviderAdapter[], options: AdapterRegistryOptions = {}) {
    this.adapters = adapters ?? [
      new OpenAICompatibleAdapter(),
      new CodexCliAdapter({ headraceHome: options.headraceHome }),
      new ClaudeCliAdapter({ headraceHome: options.headraceHome }),
      new GeminiCliAdapter({ headraceHome: options.headraceHome }),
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

  async complete(
    account: AccountRecord,
    request: CompletionRequest,
    signal?: AbortSignal,
  ): Promise<AdapterExecutionResult> {
    const adapter = this.resolve(account);
    return adapter.complete(account, request, signal);
  }

  async probeQuota(account: AccountRecord, timeoutMs?: number): Promise<QuotaProbeResult> {
    const adapter = this.resolve(account);
    if (!adapter.probeQuota) {
      return {
        ok: false,
        error: `Adapter '${adapter.name}' does not expose a zero-burn quota probe.`,
      };
    }
    return adapter.probeQuota(account, timeoutMs);
  }
}
