import { runtimeLink, runtimeMessages, createSession, deleteSession, exportSessionMarkdown, listSessions, loadSession, messagesFromEvents, newSessionId, type Session, type SessionEvent } from "../sessions/index.js";
import { randomUUID } from "node:crypto";
import fsPromises from "node:fs/promises";
import path from "node:path";
import { claimSessionRun } from "../application/sessionRunLease.js";
import { historyPaths } from "../context/rules.js";
import type { PriorCompaction } from "../core/loop.js";
import { compactedMessages } from "../sessions/threads.js";
import type { ChatMessage } from "../llm/provider.js";
import type { SourceReference } from "../sources.js";
import { CHANGE_LIMITS, withoutPatches, type ChangeArtifact } from "../core/changes.js";
import { boolFlag, expandHome, jsonLine, line, stringFlag, write, type Ctx } from "./args.js";
import { askLine } from "./runtime.js";

/* -------------------------------------------------------------------------- */
/* Sessions                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * Convert persisted messages into provider-safe history. Keep portable tool call IDs stable.
 * Older sessions without IDs and repeated IDs get deterministic substitutes. An interrupted tool batch keeps its assistant call
 * and receives an explicit "interrupted" result for every missing call: the
 * model must know that a side effect may already have happened instead of
 * silently replaying it.
 */
export function sessionHistory(messages: ReadonlyArray<{
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  tool_calls?: Array<{ id?: string; name: string; args: Record<string, unknown> }>;
  tool_call_id?: string;
  attachments?: SourceReference[];
  reasoning?: string;
}>): ChatMessage[] {
  const result: ChatMessage[] = [];
  const usedIds = new Set<string>();
  const historyId = (id: string | undefined, index: number): string => {
    const fallback = `history-${result.length}-${index}`;
    let value = id && /^[A-Za-z0-9_-]{1,64}$/.test(id) && !usedIds.has(id) ? id : fallback;
    for (let suffix = 1; usedIds.has(value); suffix++) value = `${fallback}-${suffix}`;
    usedIds.add(value);
    return value;
  };
  let pending: Array<{ sourceId?: string; id: string }> = [];
  let groupStart = -1;

  const closeIncomplete = (): void => {
    if (pending.length === 0 || groupStart < 0) return;
    for (const call of pending) {
      result.push({
        role: "tool",
        toolCallId: call.id,
        content: JSON.stringify({
          error: "interrupted before the result was saved; the tool may already have run",
          interrupted: true,
          guidance: "Verify the workspace before repeating this call. Do not assume it had no effect.",
        }),
      });
    }
    pending = [];
    groupStart = -1;
  };

  for (const message of messages) {
    if (message.role === "system") continue;
    if (message.role === "assistant") {
      closeIncomplete();
      const calls = (message.tool_calls ?? []).map((call, index) => ({
        id: historyId(call.id, index),
        name: call.name,
        args: call.args ?? {},
      }));
      groupStart = result.length;
      pending = calls.map((call, index) => ({ id: call.id, sourceId: message.tool_calls?.[index]?.id }));
      result.push({
        role: "assistant",
        content: message.content,
        toolCalls: calls.length > 0 ? calls : undefined,
        ...(typeof message.reasoning === "string" && message.reasoning ? { reasoning: message.reasoning } : {}),
      });
      continue;
    }
    if (message.role === "tool") {
      const index = pending.findIndex(({ sourceId }) => sourceId && sourceId === message.tool_call_id);
      const match = index >= 0 ? index : pending.findIndex(({ sourceId }) => !sourceId);
      if (match < 0) continue;
      const [{ id }] = pending.splice(match, 1);
      result.push({
        role: "tool",
        content: message.content,
        toolCallId: id,
      });
      continue;
    }
    if (message.role === "user") {
      closeIncomplete();
      result.push({ role: "user", content: message.content, ...(message.attachments?.length ? { attachments: message.attachments } : {}) });
    }
  }
  closeIncomplete();
  return result;
}

export interface SessionContext {
  session: Session | undefined;
  history: ChatMessage[];
  /** Workspace paths the chat worked on so far, oldest first, including those before a compaction boundary. */
  activePaths: string[];
  /** An idle/manual compaction boundary applied to `history`. */
  priorCompaction?: PriorCompaction;
}

export async function latestSession(ctx: Ctx): Promise<string | undefined> {
  const sessions = await listSessions({
    penguinHome: ctx.penguinHome,
    workspace: ctx.workspace,
  });
  return sessions[0]?.id;
}

/** Hold a chat so that neither the desktop app nor another terminal can run in it or delete it meanwhile. */
async function holdSession(ctx: Ctx, id: string, retry: string): Promise<() => Promise<void>> {
  const lease = await claimSessionRun(ctx.penguinHome, id, `terminal-${randomUUID()}`);
  if (!lease.acquired) {
    throw new Error(`Session ${id} is in use by a run in the desktop app or another terminal. ` +
      `Wait for that run to finish or stop it there, then ${retry}.`);
  }
  return lease.release;
}

/**
 * The chat of a run, new or continued. A terminal run holds it from here on: `cleanup` receives
 * the release before anything can fail. Runs inside the app (`ctx.desktop`) are held by their caller.
 */
export async function resolveSession(
  ctx: Ctx,
  providerModel: () => Promise<string>,
  prompt: string,
  cleanup: Array<() => unknown>,
): Promise<SessionContext> {
  if (boolFlag(ctx.flags, "no-session")) return { session: undefined, history: [], activePaths: [] };

  let id = stringFlag(ctx.flags, "session") ?? stringFlag(ctx.flags, "resume");
  if (boolFlag(ctx.flags, "continue") && !id) id = await latestSession(ctx);
  if (id && id !== "new") {
    if (!ctx.desktop) cleanup.push(await holdSession(ctx, id, "try again. To start a new session instead, run penguin without a session option"));
    const session = await loadSession({
      id,
      penguinHome: ctx.penguinHome,
    });
    if ((runtimeLink(session.events)?.runtime ?? "penguin") !== "penguin") throw new Error("Continue this external runtime chat from the desktop app.");
    if (session.workspace !== ctx.workspace && !ctx.desktop) {
      throw new Error(
        `Session ${session.id} belongs to ${session.workspace}; use --cwd ${session.workspace} to resume it`,
      );
    }
    const compacted = compactedMessages(messagesFromEvents, session.events, runtimeLink(session.events)?.startEventIndex ?? 0,
      ctx.desktop?.regenerateAt);
    const history = sessionHistory(runtimeMessages(session.events, ctx.desktop?.regenerateAt));
    const activePaths = historyPaths(history, ctx.workspace);
    return compacted.prior
      ? { session, history: sessionHistory(compacted.messages), activePaths, priorCompaction: compacted.prior }
      : { session, history, activePaths };
  }

  // Held before it exists, so no other process can find the new chat unheld.
  const newId = newSessionId();
  if (!ctx.desktop) cleanup.push(await holdSession(ctx, newId, "try again"));
  const session = await createSession({
    id: newId,
    workspace: ctx.workspace,
    model: await providerModel(),
    penguinHome: ctx.penguinHome,
    title: (prompt || ctx.desktop?.messageAttachments?.[0]?.name || "Code Penguin session").slice(0, 80),
    projectId: ctx.desktop?.projectId,
  });
  return { session, history: [], activePaths: [] };
}

/**
 * Fit a change artifact into the session: patches are dropped (the file list
 * kept) when the session file nears its size limit or the event would exceed
 * the per-event limit.
 */
export async function boundedChanges(file: string, event: Omit<SessionEvent, "timestamp">, changes: ChangeArtifact): Promise<ChangeArtifact> {
  const sessionBytes = await fsPromises.stat(file).then((info) => info.size, () => 0);
  if (sessionBytes + Buffer.byteLength(JSON.stringify(changes)) > CHANGE_LIMITS.sessionSoftLimitBytes) {
    return withoutPatches(changes, "session_limit");
  }
  // Leave headroom under the 64 KiB session event limit for the timestamp and redaction markers.
  if (Buffer.byteLength(JSON.stringify({ ...event, changes })) > 60 * 1024) return withoutPatches(changes, "call_limit");
  return changes;
}

export function sessionEventFor(message: ChatMessage): Omit<SessionEvent, "timestamp"> {
  if (message.role === "assistant") {
    return {
      type: "assistant",
      role: "assistant",
      content: message.content,
      tool_calls: message.toolCalls?.map((call) => ({ id: call.id, name: call.name, args: call.args })),
    };
  }
  if (message.role === "tool") {
    return {
      type: "tool",
      role: "tool",
      content: message.content,
      tool_call_id: message.toolCallId,
    };
  }
  return {
    type: "user",
    role: "user",
    content: message.content,
    ...(message.attachments?.length ? { attachments: [...message.attachments] } : {}),
  };
}

export function formatSessionTable(
  sessions: Awaited<ReturnType<typeof listSessions>>,
): string {
  if (sessions.length === 0) return "no sessions\n";
  const lines = ["ID                         UPDATED                  MSGS  TITLE"];
  for (const session of sessions) {
    lines.push(
      `${session.id.padEnd(26)} ${session.updatedAt.slice(0, 19).padEnd(24)} ` +
        `${String(session.messageCount).padStart(4)}  ${session.title ?? ""}`,
    );
  }
  return lines.join("\n") + "\n";
}

export async function sessionCommand(ctx: Ctx, resumeRun: (ctx: Ctx) => Promise<number>): Promise<number> {
  const sub = ctx.args.shift() ?? "list";
  if (sub === "list" || sub === "ls") {
    const sessions = await listSessions({
      penguinHome: ctx.penguinHome,
      workspace: boolFlag(ctx.flags, "all") ? undefined : ctx.workspace,
    });
    if (boolFlag(ctx.flags, "json")) jsonLine(ctx.stdout, sessions);
    else write(ctx.stdout, formatSessionTable(sessions));
    return 0;
  }
  const id = ctx.args.shift();
  if (!id) throw new Error(`session ${sub} requires a session id`);
  if (sub === "show") {
    const session = await loadSession({ id, penguinHome: ctx.penguinHome, workspace: ctx.workspace });
    if (boolFlag(ctx.flags, "json")) {
      jsonLine(ctx.stdout, session);
    } else {
      line(ctx.stdout, `session ${session.id}`);
      line(ctx.stdout, `workspace ${session.workspace}`);
      line(ctx.stdout, `model ${session.model}`);
      line(ctx.stdout, `events ${session.events.length}`);
      for (const event of session.events.slice(-20)) {
        const text = (event.content ?? "").replace(/\s+/g, " ").slice(0, 180);
        line(ctx.stdout, `${event.type.padEnd(9)} ${text}`);
      }
    }
    return 0;
  }
  if (sub === "export") {
    const session = await loadSession({ id, penguinHome: ctx.penguinHome, workspace: ctx.workspace });
    const markdown = exportSessionMarkdown(session);
    const output = stringFlag(ctx.flags, "output");
    if (output) {
      const file = path.resolve(ctx.workspace, expandHome(output));
      await fsPromises.writeFile(file, markdown, "utf8");
      line(ctx.stdout, file);
    } else {
      write(ctx.stdout, markdown);
    }
    return 0;
  }
  if (sub === "delete" || sub === "rm") {
    if (!boolFlag(ctx.flags, "yes")) {
      if (!ctx.stdin.isTTY) throw new Error("session delete requires --yes in non-interactive mode");
      const answer = await askLine(ctx, `Delete ${id}? type the session id: `);
      if (answer.trim() !== id) throw new Error("session deletion cancelled");
    }
    const release = await holdSession(ctx, id, "delete it again");
    try { await deleteSession({ id, penguinHome: ctx.penguinHome }); }
    finally { await release(); }
    line(ctx.stdout, `deleted ${id}`);
    return 0;
  }
  if (sub === "resume") {
    ctx.flags.resume = id;
    ctx.args = ctx.args.slice(0);
    return resumeRun(ctx);
  }
  throw new Error(`unknown session command: ${sub}`);
}
