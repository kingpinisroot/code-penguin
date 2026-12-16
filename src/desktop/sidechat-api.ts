// PENGUIN: Sidechat routes. See src/desktop/SIDECHAT_CONTRACT.md.
//
//   GET    /api/sessions/:id/sidechat            history, usage, active response, model, limits
//   POST   /api/sessions/:id/sidechat            open (create if missing); same payload
//   DELETE /api/sessions/:id/sidechat            clear the stored history
//   POST   /api/sessions/:id/sidechat/messages   send a message; NDJSON stream of the answer
//   POST   /api/sessions/:id/sidechat/stop       stop the active response
//
// None of these touch the main run slot, the chat's run lease, approvals,
// guidance, the transcript or its read state.
import type { IncomingMessage, ServerResponse } from "node:http";
import type { LlmProvider } from "../llm/provider.js";
import type { Session } from "../sessions/index.js";
import { RequestError, record } from "./request.js";
import {
  buildSidechatSnapshot, runSidechatResponse, SIDECHAT_API_VERSION, SIDECHAT_LIMITS, sidechatId, type SidechatManager,
  type SidechatMessage, type SidechatModel, type SidechatRecord, type SidechatStore,
} from "./sidechat.js";

export interface SidechatRouteContext {
  store: SidechatStore;
  manager: SidechatManager;
  sessionById(id: string): Promise<Session>;
  body(request: IncomingMessage): Promise<Record<string, unknown>>;
  json(response: ServerResponse, value: unknown, status?: number): void;
  /** Project shown in the snapshot header. */
  projectName(session: Session): string | undefined;
  /** Whether the main conversation has a run in progress. */
  mainRunActive(session: Session): Promise<boolean>;
  /** The chat's model selection, or a requested one, without resolving credentials. Throws RequestError invalid_model. */
  describeModel(session: Session, requested?: { provider: string; model: string }): Promise<SidechatModel>;
  /** Resolve exactly that model. No fallback routes. */
  resolveModel(session: Session, model: SidechatModel): Promise<{ provider: LlmProvider; model: string }>;
}

const ROUTE = /^\/api\/sessions\/([a-z0-9][a-z0-9-]{0,127})\/sidechat(?:\/(messages|stop))?$/i;
const HISTORY_DEFAULT: number = SIDECHAT_LIMITS.historyMessages;

function invalid(parameter: string, message: string, code = "invalid_parameter", status = 400): never {
  throw new RequestError(status, message, code, { parameter });
}

function onlyKeys(input: Record<string, unknown>, keys: string[]) {
  const extra = Object.keys(input).find((key) => !keys.includes(key));
  if (extra) invalid(extra.slice(0, 40), `Unknown field: ${extra.slice(0, 40)}.`);
}

function view(record: SidechatRecord | null, limit: number) {
  if (!record) return null;
  const messages = record.messages.slice(-limit);
  return {
    id: record.id, createdAt: record.createdAt, updatedAt: record.updatedAt, messages,
    totalMessages: record.messages.length, hasMore: record.messages.length > messages.length,
    droppedMessages: record.droppedMessages, usage: record.usage,
  };
}

async function payload(ctx: SidechatRouteContext, session: Session, record: SidechatRecord | null, limit = HISTORY_DEFAULT) {
  let model: SidechatModel | null = null;
  try { model = await ctx.describeModel(session); } catch { /* reported when a message is sent */ }
  return {
    version: SIDECHAT_API_VERSION, sessionId: session.id, sidechat: view(record, limit),
    active: ctx.manager.active(session.id), model, transient: false, limits: { ...SIDECHAT_LIMITS },
  };
}

function parseLimit(value: string | null) {
  if (value === null) return HISTORY_DEFAULT;
  const limit = Number(value);
  if (!/^\d+$/.test(value) || limit < 1 || limit > SIDECHAT_LIMITS.historyMessages) {
    invalid("limit", `limit must be from 1 to ${SIDECHAT_LIMITS.historyMessages}.`);
  }
  return limit;
}

async function sendMessage(request: IncomingMessage, response: ServerResponse, ctx: SidechatRouteContext, sessionId: string) {
  const input = record(await ctx.body(request));
  onlyKeys(input, ["text", "provider", "model", "throughEventIndex"]);
  if (typeof input.text !== "string" || !input.text.trim()) invalid("text", "Enter a message.");
  const text = (input.text as string).trim();
  if (text.length > SIDECHAT_LIMITS.messageChars) {
    invalid("text", `Messages are limited to ${SIDECHAT_LIMITS.messageChars} characters.`, "message_too_large", 413);
  }
  if ((input.provider === undefined) !== (input.model === undefined) ||
      (input.provider !== undefined && (typeof input.provider !== "string" || typeof input.model !== "string"))) {
    invalid("model", "Pass provider and model together, or neither to use the chat's model.", "invalid_model");
  }
  if (input.throughEventIndex !== undefined && !Number.isInteger(input.throughEventIndex)) {
    invalid("throughEventIndex", "throughEventIndex must be an event index.", "invalid_snapshot_point");
  }
  const session = await ctx.sessionById(sessionId);
  const model = await ctx.describeModel(session, input.provider === undefined ? undefined
    : { provider: input.provider as string, model: input.model as string });
  // Validate the snapshot point before taking a slot.
  const mainRunActive = await ctx.mainRunActive(session);
  const snapshot = buildSidechatSnapshot({ session, projectName: ctx.projectName(session), mainRunActive,
    throughEventIndex: input.throughEventIndex as number | undefined });

  const run = ctx.manager.begin(session.id);
  try {
    let resolved: { provider: LlmProvider; model: string };
    try { resolved = await ctx.resolveModel(session, model); }
    catch (error) {
      if (error instanceof RequestError) throw error;
      throw new RequestError(503, `${model.displayName} is not available. Check the provider settings.`, "provider_unavailable",
        { provider: model.provider, model: model.model });
    }
    const existing = await ctx.store.read(session.id);
    const sidechat = existing ?? (await ctx.store.open(session.id)).record;
    if (run.signal.aborted) throw new RequestError(409, "The sidechat was stopped before it started.", "conversation_closing");

    const send = (type: string, data?: unknown) => {
      if (!response.destroyed && !response.writableEnded) response.write(JSON.stringify({ type, data, at: Date.now() }) + "\n");
    };
    // A closed connection stops the response; the stop route does the same explicitly.
    response.on("close", () => { if (!response.writableEnded) ctx.manager.stop(session.id, run.runId, "disconnected"); });
    response.writeHead(200, { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store" });
    const started = Date.now();
    const userMessage: SidechatMessage = { id: sidechatId("scm"), role: "user", content: text, at: new Date().toISOString(),
      runId: run.runId, snapshot: snapshot.info };
    send("sidechat_started", { version: SIDECHAT_API_VERSION, runId: run.runId, sidechatId: sidechat.id, sessionId: session.id,
      userMessage, model, snapshot: snapshot.info });

    const outcome = await runSidechatResponse({
      provider: resolved.provider, model: resolved.model, snapshot: snapshot.text, history: sidechat.messages, text,
      signal: run.signal,
      onText: (value) => send("sidechat_delta", { runId: run.runId, text: value }),
      // The sidechat contract reports request and retry progress only.
      onStatus: (status) => {
        if (status.phase !== "request" && status.phase !== "retry") return;
        send("sidechat_status", { runId: run.runId, phase: status.phase, attempt: status.attempt,
          maxAttempts: status.maxAttempts, ...(status.delayMs !== undefined ? { delayMs: status.delayMs } : {}) });
      },
    });
    const reason = outcome.status === "cancelled" ? run.reason() ?? "user" : undefined;
    const answer: SidechatMessage = {
      id: sidechatId("scm"), role: "assistant", content: outcome.content, at: new Date().toISOString(), runId: run.runId,
      status: outcome.status, model: { ...model, ...(outcome.responseModel ? { responseModel: outcome.responseModel } : {}) },
      durationMs: Date.now() - started,
      ...(outcome.error ? { error: outcome.error } : {}), ...(reason ? { cancelReason: reason } : {}),
      ...(outcome.usage ? { usage: outcome.usage } : {}), ...(outcome.truncated ? { truncated: true } : {}),
    };
    // Nothing is written once the conversation is being deleted or gone.
    let persisted = false;
    if (!ctx.manager.isClosing(session.id) && await ctx.sessionById(session.id).then(() => true, () => false)) {
      try {
        await ctx.store.append(session.id, [userMessage, answer], {
          responses: outcome.status === "completed" ? 1 : 0, failed: outcome.status === "failed" ? 1 : 0,
          cancelled: outcome.status === "cancelled" ? 1 : 0,
          promptTokens: outcome.usage?.promptTokens ?? 0, completionTokens: outcome.usage?.completionTokens ?? 0,
        });
        persisted = true;
      } catch { /* reported as persisted: false */ }
    }
    if (outcome.status === "completed") send("sidechat_completed", { runId: run.runId, message: answer, persisted });
    else if (outcome.status === "cancelled") send("sidechat_cancelled", { runId: run.runId, reason, message: answer, persisted });
    else send("sidechat_error", { runId: run.runId, code: outcome.error?.code ?? "provider_error",
      message: outcome.error?.message ?? "The model request failed.", answer, persisted });
    send("sidechat_finished", { runId: run.runId, status: outcome.status });
    response.end();
  } finally {
    run.end();
  }
}

/** Returns true when the route was handled. */
export async function handleSidechatRoute(request: IncomingMessage, response: ServerResponse, url: URL,
  ctx: SidechatRouteContext): Promise<boolean> {
  const match = url.pathname.match(ROUTE);
  if (!match) return false;
  const [, sessionId, action] = match;
  const method = request.method ?? "GET";
  if (!action && method === "GET") {
    const limit = parseLimit(url.searchParams.get("limit"));
    const session = await ctx.sessionById(sessionId);
    ctx.json(response, await payload(ctx, session, await ctx.store.read(session.id), limit));
    return true;
  }
  if (!action && method === "POST") {
    const session = await ctx.sessionById(sessionId);
    if (ctx.manager.isClosing(session.id)) throw new RequestError(409, "This conversation is being deleted.", "conversation_closing");
    const { record: opened, created } = await ctx.store.open(session.id);
    ctx.json(response, await payload(ctx, session, opened), created ? 201 : 200);
    return true;
  }
  if (!action && method === "DELETE") {
    const session = await ctx.sessionById(sessionId);
    if (ctx.manager.active(session.id)) throw new RequestError(409, "Stop the sidechat response before clearing it.", "sidechat_busy");
    ctx.json(response, { version: SIDECHAT_API_VERSION, sessionId: session.id, cleared: await ctx.store.clear(session.id) });
    return true;
  }
  if (action === "messages" && method === "POST") {
    await sendMessage(request, response, ctx, sessionId);
    return true;
  }
  if (action === "stop" && method === "POST") {
    const input = record(await ctx.body(request));
    onlyKeys(input, ["runId"]);
    if (input.runId !== undefined && (typeof input.runId !== "string" || !/^scr_[0-9a-f]{24}$/.test(input.runId))) {
      invalid("runId", "runId must come from sidechat_started.");
    }
    const session = await ctx.sessionById(sessionId);
    const runId = input.runId as string | undefined;
    if (!ctx.manager.stop(session.id, runId, "user")) {
      throw new RequestError(409, "No sidechat response is running.", "sidechat_not_running");
    }
    ctx.json(response, { version: SIDECHAT_API_VERSION, sessionId: session.id, stopped: true, runId: runId ?? null });
    return true;
  }
  throw new RequestError(405, "Method not allowed.", "method_not_allowed");
}
