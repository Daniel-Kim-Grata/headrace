import type { AccountRecord } from "@headrace/core";
import { MockProviderAdapter } from "./mock.js";
import { OpenAICompatibleAdapter } from "./openaiCompat.js";
import type { AdapterExecutionResult, CompletionRequest, ProviderAdapter } from "./types.js";

export class AdapterRegistry {
  private readonly adapters: ProviderAdapter[];

  constructor(adapters?: ProviderAdapter[]) {
    this.adapters = adapters ?? [new OpenAICompatibleAdapter(), new MockProviderAdapter()];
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
}
