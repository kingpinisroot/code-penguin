import path from "node:path";
import { isExternalRuntime, type ExternalRuntimeId, type RuntimeLink } from "../runtime/agent.js";
import { selectedSessionEvents } from "./variants.js";
import { redactSecretsInString } from "./redaction.js";
import type { ChatSettings, SessionEvent, SessionPreview, SessionTokenUsage, SessionUsage, SessionWorktree } from "./index.js";

export function chatSettings(events: readonly SessionEvent[]): ChatSettings {
  let settings: ChatSettings = {};
  for (const event of events) {
    if (event.type !== "meta") continue;
    if (event.runtimeSegments) settings = settings.goal ? { goal: settings.goal } : {};
    if (event.chatSettings) Object.assign(settings, event.chatSettings);
  }
  if (settings.model?.provider === "mock") settings.model = null;
  return settings;
}

const LEGACY_RUNTIME_LABELS: Record<ExternalRuntimeId, string> = {
  codex: "Codex", antigravity: "Antigravity", opencode: "OpenCode", claude: "Claude Code",
  muse: "Muse Code",
};

/** Event indexes exclude the JSONL file header. Legacy links never split a transcript. */
export function runtimeSegments(events: readonly SessionEvent[], nativeId?: string): RuntimeLink[] {
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index];
    if (event.type !== "meta") continue;
    if (event.runtimeSegments) return event.runtimeSegments;
    const link = event.runtimeLink as Partial<RuntimeLink> | undefined;
    if (link && isExternalRuntime(link.runtime) && typeof link.threadId === "string" && link.threadId) {
      return [{ runtime: link.runtime, threadId: link.threadId, startEventIndex: 0,
        label: LEGACY_RUNTIME_LABELS[link.runtime] }];
    }
  }
  return nativeId ? [{ runtime: "penguin", threadId: nativeId, startEventIndex: 0, label: "Penguin" }] : [];
}

export function runtimeLink(events: readonly SessionEvent[]) {
  return runtimeSegments(events).at(-1);
}


export function sessionWorktree(value: unknown): SessionWorktree | undefined {
  if (!isPlainObject(value)) return undefined;
  const { path: folder, branch, base, projectWorkspace, createdAt } = value;
  if ([folder, branch, base, projectWorkspace, createdAt].some((item) => typeof item !== "string" || !item || item.length > 4096)) return undefined;
  if (!path.isAbsolute(folder as string) || !path.isAbsolute(projectWorkspace as string)) return undefined;
  return { path: folder as string, branch: branch as string, base: base as string, projectWorkspace: projectWorkspace as string,
    createdAt: createdAt as string };
}

const PREVIEW_CHARS = 200;

function previewText(value: string | undefined): string | undefined {
  const text = value?.replace(/\s+/g, " ").trim();
  if (!text) return undefined;
  const clipped = text.length > PREVIEW_CHARS ? `${text.slice(0, PREVIEW_CHARS - 1)}…` : text;
  return redactSecretsInString(clipped);
}

/** Compute the picker preview from canonical events (selected variants, visible turns only). */
export function sessionPreview(events: SessionEvent[], selected = selectedSessionEvents(events)): SessionPreview {
  let firstPrompt: string | undefined;
  let last: SessionEvent | undefined;
  for (const { event } of selected) {
    if (event.reverted || event.runtimeHandoff) continue;
    // Background results are Code Penguin's messages, not the user's prompt.
    if (event.type === "user" && event.role === "user" && event.background) continue;
    if (event.type === "user" && event.role === "user") {
      firstPrompt ??= previewText(event.content);
      last = event;
    } else if (event.type === "assistant" && event.role === "assistant" && event.content?.trim()) last = event;
  }
  const lastMessage = previewText(last?.content);
  return { ...(firstPrompt ? { firstPrompt } : {}), ...(lastMessage ? { lastMessage, lastRole: last!.role as "user" | "assistant" } : {}) };
}

export function buildUsage(events: SessionEvent[], selected = selectedSessionEvents(events)): SessionUsage {
  let messageCount = 0;
  let toolCallCount = 0;
  let totalChars = 0;
  let lastActivity = "";
  for (const { event: ev } of selected) {
    if (ev.type === "user" || ev.type === "assistant" || ev.type === "tool") {
      messageCount++;
    }
    if (ev.type === "assistant" && ev.tool_calls) {
      toolCallCount += ev.tool_calls.length;
    }
    if (ev.content) totalChars += ev.content.length;
    if (ev.timestamp > lastActivity) lastActivity = ev.timestamp;
  }
  return { messageCount, toolCallCount, totalChars, lastActivity };
}


export function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/** Preserve historical counters without guessing their provenance. */
export function summarizeTokenUsage(events: readonly SessionEvent[]): SessionTokenUsage {
  const result: SessionTokenUsage = { reported: {}, estimated: {}, legacy: {}, availability: "unavailable" };
  const add = (target: Record<string, number>, source: unknown) => {
    if (!isPlainObject(source)) return;
    for (const key of ["promptTokens", "completionTokens", "totalTokens", "cachedInputTokens", "cacheCreationInputTokens", "reasoningOutputTokens"]) {
      const value = source[key];
      if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
        target[key] = (target[key] ?? 0) + value;
      }
    }
  };
  for (const event of events) {
    if (event.runUsageDetails && typeof event.runUsageDetails === "object") {
      const details = event.runUsageDetails as Record<string, unknown>;
      add(result.reported, details.reported);
      add(result.estimated, details.estimated);
    } else if (event.runUsage) add(result.legacy, event.runUsage);
  }
  if ([result.reported, result.estimated, result.legacy].some((group) => Object.keys(group).length)) {
    result.availability = "available";
  }
  return result;
}
