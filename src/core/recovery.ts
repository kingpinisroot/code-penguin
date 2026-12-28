// PENGUIN: history validation, recovery policy, skipped-tool markers and doom-loop helpers.
import type { ChatMessage } from "../llm/provider.js";
import { PROVIDER_RETRY } from "../llm/routing.js";

export interface RecoveryPolicy {
  /** Emergency compactions after a provider context-limit rejection (default 3). */
  maxContextRecoveries?: number;
  /** Continuations after an output-limit truncation (default 0: stop). */
  maxTruncationRecoveries?: number;
  /** Retries after a retryable provider failure with no visible output (default 0). */
  maxProviderRecoveries?: number;
  /** Backoff before the first provider recovery; doubles on every further one, up to 15 s (default 15000). */
  providerBackoffMs?: number;
  /** Consecutive identical failing tool calls that stop the run (default 6; hints start at 3). */
  maxIdenticalErrors?: number;
}

export interface RecoveryStats {
  contextCompactions: number;
  truncationContinuations: number;
  providerRetries: number;
  loopGuardInterventions: number;
}

/** Tool result recorded for a call the turn limit prevented from starting. */
export const TURN_LIMIT_SKIPPED_RESULT = JSON.stringify({
  error: "not run: the run reached its model turn limit before this call started",
  notRun: true,
  reason: "turn_limit",
  guidance: "This call had no effect. Issue it again if it is still needed.",
});

/** Tool result recorded for a call that a safe pause prevented from starting. */
export const TURN_PAUSED_SKIPPED_RESULT = JSON.stringify({
  error: "not run: the user safely paused this run before this call started",
  notRun: true,
  reason: "paused",
  guidance: "This call had no effect. Resume or reissue it when continuing.",
});

/** Tool result recorded for a call proposed by a response cut off at the output limit. */
export const TURN_TRUNCATED_SKIPPED_RESULT = JSON.stringify({
  error: "not run: the response was truncated by the output limit, so this call's arguments may be incomplete",
  notRun: true,
  reason: "truncated",
  guidance: "This call had no effect. Reissue it with complete arguments, splitting large content into smaller steps.",
});

/** Tool result recorded for calls left unstarted when the doom-loop guard stopped the run. */
export const LOOP_GUARD_SKIPPED_RESULT = JSON.stringify({
  error: "not run: the run stopped after repeated identical failing tool calls",
  notRun: true,
  reason: "loop_guard",
  guidance: "This call had no effect. Change the approach before retrying.",
});

/** Tool result recorded when urgent steering redirects before unstarted calls start. */
export const TURN_STEERED_SKIPPED_RESULT = JSON.stringify({
  error: "not run: user sent steering guidance before this call started",
  notRun: true,
  reason: "steered",
  guidance: "This call had no effect. Follow the user's new instruction.",
});

/** Tool result recorded for calls left unstarted when an error ended the run. */
export const RUN_FAILED_SKIPPED_RESULT = JSON.stringify({
  error: "not run: the run ended with an error before this call started",
  notRun: true,
  reason: "failed",
  guidance: "This call had no effect. Issue it again if it is still needed.",
});

/** Tool result of a started call whose own result is missing: the run broke or closed before it was saved. */
export const INTERRUPTED_RESULT = JSON.stringify({
  error: "interrupted before the result was saved; the tool may already have run",
  interrupted: true,
  guidance: "Verify the workspace before repeating this call. Do not assume it had no effect.",
});

/** Guidance the model receives after a truncated response when recovery continues the run. */
export const TRUNCATION_RECOVERY_GUIDANCE =
  "[Recovery] Your previous response was cut off by the output token limit, so any tool calls in it were not run. " +
  "Continue the task in smaller steps: write or patch files in smaller pieces, keep explanations brief, and issue complete tool calls.";

export function isTruncatedFinish(reason: string | undefined): boolean {
  return reason === "length" || reason === "max_tokens" || reason === "max_output_tokens";
}

/**
 * Validate a resumed transcript before handing it to a provider. Providers
 * reject tool results without their matching assistant call, so loading a
 * damaged session must fail early with an actionable message rather than
 * producing a confusing upstream 400 response.
 */
export function normalizeHistory(history: readonly ChatMessage[]): ChatMessage[] {
  const output: ChatMessage[] = [];
  let openCalls = new Set<string>();
  for (const [index, message] of history.entries()) {
    if (!message || typeof message !== "object" || typeof message.content !== "string") {
      throw new Error(`AgentLoop: history[${index}] is not a valid chat message`);
    }
    if (message.role === "system") {
      throw new Error("AgentLoop: history must not contain system messages");
    }
    if (message.role === "assistant") {
      if (openCalls.size > 0) {
        throw new Error(
          `AgentLoop: history[${index}] starts a new assistant turn before tool results were supplied`,
        );
      }
      const calls = message.toolCalls?.map((call) => {
        if (!call.id || !call.name || !call.args || typeof call.args !== "object") {
          throw new Error(`AgentLoop: history[${index}] contains an invalid tool call`);
        }
        if (openCalls.has(call.id)) {
          throw new Error(`AgentLoop: history[${index}] repeats tool call id "${call.id}"`);
        }
        openCalls.add(call.id);
        return { id: call.id, name: call.name, args: { ...call.args } };
      });
      output.push({
        role: "assistant",
        content: message.content,
        toolCalls: calls && calls.length > 0 ? calls : undefined,
        ...(typeof message.reasoning === "string" && message.reasoning ? { reasoning: message.reasoning } : {}),
      });
      continue;
    }
    if (message.role === "tool") {
      if (!message.toolCallId || !openCalls.has(message.toolCallId)) {
        throw new Error(
          `AgentLoop: history[${index}] is a tool result without a matching assistant call`,
        );
      }
      openCalls.delete(message.toolCallId);
      output.push({
        role: "tool",
        content: message.content,
        toolCallId: message.toolCallId,
      });
      continue;
    }
    if (message.role !== "user") {
      throw new Error(`AgentLoop: history[${index}] has unknown role "${String(message.role)}"`);
    }
    if (openCalls.size > 0) {
      throw new Error(
        `AgentLoop: history[${index}] is a user message before pending tool results`,
      );
    }
    output.push({ role: "user", content: message.content, ...(message.attachments?.length ? { attachments: message.attachments } : {}) });
  }
  if (openCalls.size > 0) {
    throw new Error(
      `AgentLoop: history ends with ${openCalls.size} unresolved tool call(s); ` +
        `resume after the tool results are recorded or start a new session`,
    );
  }
  return output;
}

export function parseToolResult(content: string): Record<string, unknown> | undefined {
  if (!content.startsWith("{")) return undefined;
  try {
    const value: unknown = JSON.parse(content);
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}

export function resolveRecoveryPolicy(policy: RecoveryPolicy | undefined): Required<RecoveryPolicy> {
  const count = (value: number | undefined, fallback: number) =>
    value === undefined || !Number.isFinite(value) ? fallback : Math.max(0, Math.floor(value));
  const identical = count(policy?.maxIdenticalErrors, 6);
  return {
    maxContextRecoveries: count(policy?.maxContextRecoveries, 3),
    maxTruncationRecoveries: count(policy?.maxTruncationRecoveries, 0),
    maxProviderRecoveries: count(policy?.maxProviderRecoveries, 0),
    providerBackoffMs: Math.min(PROVIDER_RETRY.maxDelayMs, count(policy?.providerBackoffMs, PROVIDER_RETRY.maxDelayMs)),
    // 0 disables the guard.
    maxIdenticalErrors: identical === 0 ? Infinity : identical,
  };
}

/** JSON with object keys sorted, so equal arguments compare equal regardless of key order. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

export function withLoopGuardHint(content: string, count: number, limit: number): string {
  const loopGuard = {
    repeatedFailures: count,
    ...(Number.isFinite(limit) ? { stopsAt: limit } : {}),
    guidance: "This exact call has failed repeatedly with the same arguments. Do not repeat it unchanged: " +
      "re-read the relevant files or state, change the arguments or approach, or explain the blocker.",
  };
  const parsed = parseToolResult(content);
  return parsed ? JSON.stringify({ ...parsed, loopGuard }) : JSON.stringify({ error: content, loopGuard });
}

export function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}

export function removeOrphanToolResults(messages: ChatMessage[]): ChatMessage[] {
  const activeCalls = new Set<string>();
  const kept: ChatMessage[] = [];
  for (const message of messages) {
    if (message.role === "assistant") {
      activeCalls.clear();
      for (const call of message.toolCalls ?? []) activeCalls.add(call.id);
      kept.push(message);
      continue;
    }
    if (message.role === "tool") {
      if (!message.toolCallId || !activeCalls.has(message.toolCallId)) continue;
      activeCalls.delete(message.toolCallId);
    }
    kept.push(message);
  }
  return kept;
}
