import { randomUUID } from "node:crypto";
import type { AccountRecord, AuthErrorSignal } from "@headrace/core";
import type { AdapterExecutionResult, CompletionRequest, ProviderAdapter } from "./types.js";

export interface MockAdapterOptions {
  /** When false (default), only handles explicit mock accounts without a live baseUrl. */
  allowAll?: boolean;
}

/**
 * Deterministic local/demo adapter supporting scripted fault injection per account.
 * By default only matches explicit mock accounts (`quota.source === "mock"` with no `baseUrl`)
 * so real configured accounts fail closed instead of receiving fabricated demo text.
 */
export class MockProviderAdapter implements ProviderAdapter {
  readonly name = "mock";
  private readonly allowAll: boolean;
  private readonly scriptedFaults = new Map<string, AuthErrorSignal[]>();
  public readonly callLog: Array<{ accountId: string; model: string }> = [];

  constructor(options: MockAdapterOptions = {}) {
    this.allowAll = options.allowAll === true;
  }

  supports(account: AccountRecord): boolean {
    if (this.allowAll) return true;
    return account.quota.source === "mock" && !account.baseUrl;
  }

  injectFault(accountId: string, error: Omit<AuthErrorSignal, "accountId">): void {
    const queue = this.scriptedFaults.get(accountId) ?? [];
    queue.push({ ...error, accountId });
    this.scriptedFaults.set(accountId, queue);
  }

  async complete(
    account: AccountRecord,
    request: CompletionRequest,
  ): Promise<AdapterExecutionResult> {
    this.callLog.push({ accountId: account.id, model: request.model });
    const faults = this.scriptedFaults.get(account.id);
    if (faults && faults.length > 0) {
      const next = faults.shift();
      if (next) {
        return { ok: false, error: next };
      }
    }

    const lastUserMessage =
      [...request.messages].reverse().find((m) => m.role === "user")?.content ?? "";
    const preview = lastUserMessage.slice(0, 120);
    const content = `[Headrace demo response via ${account.label} (${request.model})] Handled request: ${preview}`;
    const promptTokens = Math.max(12, Math.ceil(lastUserMessage.length / 4));
    const completionTokens = Math.max(16, Math.ceil(content.length / 4));

    return {
      ok: true,
      response: {
        id: `chatcmpl_${randomUUID().slice(0, 12)}`,
        model: request.model,
        content,
        finishReason: "stop",
        usage: {
          promptTokens,
          completionTokens,
          totalTokens: promptTokens + completionTokens,
        },
      },
    };
  }
}
