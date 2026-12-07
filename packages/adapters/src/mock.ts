import { randomUUID } from "node:crypto";
import type { AccountRecord, AuthErrorSignal } from "@headrace/core";
import type { AdapterExecutionResult, CompletionRequest, ProviderAdapter } from "./types.js";

/**
 * Deterministic local/demo adapter supporting scripted fault injection per account.
 * Allows full end-to-end testing of multi-account failover, quota draining, and
 * OpenAI-compatible gateway behavior without spending live tokens.
 */
export class MockProviderAdapter implements ProviderAdapter {
  readonly name = "mock";
  private readonly scriptedFaults = new Map<string, AuthErrorSignal[]>();
  public readonly callLog: Array<{ accountId: string; model: string }> = [];

  supports(_account: AccountRecord): boolean {
    return true;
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
