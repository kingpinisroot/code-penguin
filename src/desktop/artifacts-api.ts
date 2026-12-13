// PENGUIN: Artifact routes. See src/desktop/ARTIFACTS_CONTRACT.md.
//
//   GET    /api/sessions/:id/artifacts                list (metadata only)
//   POST   /api/sessions/:id/artifacts                create, or { messageId } to save an assistant message
//   GET    /api/sessions/:id/artifacts/:artifactId    read with content
//   PATCH  /api/sessions/:id/artifacts/:artifactId    change title, content or language
//   DELETE /api/sessions/:id/artifacts/:artifactId    remove
//
// Artifacts never touch the transcript, the run slot or the chat's run lease.
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Session } from "../sessions/index.js";
import {
  ARTIFACT_FORMATS, ARTIFACT_LIMITS, ARTIFACTS_API_VERSION, RESERVED_ARTIFACT_FORMATS, titleFromContent,
  type Artifact, type ArtifactMeta, type ArtifactStore,
} from "./artifacts.js";
import { RequestError, record } from "./request.js";

export interface ArtifactRouteContext {
  store: ArtifactStore;
  sessionById(id: string): Promise<Session>;
  body(request: IncomingMessage): Promise<Record<string, unknown>>;
  json(response: ServerResponse, value: unknown, status?: number): void;
  /** Tell project event streams about a change. */
  changed(session: Session, action: "created" | "updated" | "removed", artifact: Pick<ArtifactMeta, "id" | "revision"> & Partial<ArtifactMeta>): void;
}

const ROUTE = /^\/api\/sessions\/([a-z0-9][a-z0-9-]{0,127})\/artifacts(?:\/([^/]+))?$/i;

function onlyKeys(input: Record<string, unknown>, keys: string[]) {
  const extra = Object.keys(input).find((key) => !keys.includes(key));
  if (extra) throw new RequestError(400, `Unknown field: ${extra.slice(0, 40)}.`, "invalid_parameter", { parameter: extra.slice(0, 40) });
}

async function session(ctx: ArtifactRouteContext, id: string) {
  try { return await ctx.sessionById(id); }
  catch (error) {
    if (error instanceof RequestError && error.status === 404) throw new RequestError(404, "This conversation no longer exists.", "session_not_found");
    throw error;
  }
}

/** Content of an assistant message, addressed by its timeline ID `<sessionId>:<eventIndex>`. */
function messageContent(chat: Session, messageId: unknown) {
  const match = typeof messageId === "string" ? /^(.+):(\d{1,7})$/.exec(messageId) : null;
  const event = match && match[1] === chat.id ? chat.events[Number(match[2])] : undefined;
  if (!event || event.type !== "assistant" || event.role !== "assistant" || event.reverted || typeof event.content !== "string" || !event.content.trim()) {
    throw new RequestError(400, "Choose an agent message with text to save as an artifact.", "invalid_message", { parameter: "messageId" });
  }
  return event.content;
}

const view = (artifact: Artifact) => ({ version: ARTIFACTS_API_VERSION, artifact });

export async function handleArtifactRoute(request: IncomingMessage, response: ServerResponse, url: URL,
  ctx: ArtifactRouteContext): Promise<boolean> {
  const match = url.pathname.match(ROUTE);
  if (!match) return false;
  const [, sessionId, artifactId] = match;
  const method = request.method ?? "GET";
  if (!artifactId && method === "GET") {
    const chat = await session(ctx, sessionId);
    ctx.json(response, { version: ARTIFACTS_API_VERSION, sessionId: chat.id, artifacts: await ctx.store.list(chat.id),
      formats: [...ARTIFACT_FORMATS], reservedFormats: [...RESERVED_ARTIFACT_FORMATS], limits: { ...ARTIFACT_LIMITS } });
    return true;
  }
  if (!artifactId && method === "POST") {
    const input = record(await ctx.body(request));
    const chat = await session(ctx, sessionId);
    let artifact: Artifact;
    if (input.messageId !== undefined) {
      onlyKeys(input, ["messageId", "title"]);
      const content = messageContent(chat, input.messageId);
      artifact = await ctx.store.create(chat.id, { title: input.title ?? titleFromContent(content), format: "markdown", content },
        { kind: "message", messageId: input.messageId as string });
    } else {
      onlyKeys(input, ["title", "format", "language", "content"]);
      artifact = await ctx.store.create(chat.id, input, { kind: "user" });
    }
    ctx.changed(chat, "created", artifact);
    ctx.json(response, view(artifact), 201);
    return true;
  }
  if (!artifactId) return false;
  const chat = await session(ctx, sessionId);
  if (method === "GET") {
    ctx.json(response, view(await ctx.store.read(chat.id, artifactId)));
    return true;
  }
  if (method === "PATCH") {
    const input = record(await ctx.body(request));
    onlyKeys(input, ["title", "content", "language", "baseRevision"]);
    const artifact = await ctx.store.update(chat.id, artifactId, input, "user");
    ctx.changed(chat, "updated", artifact);
    ctx.json(response, view(artifact));
    return true;
  }
  if (method === "DELETE") {
    await ctx.store.remove(chat.id, artifactId);
    ctx.changed(chat, "removed", { id: artifactId, revision: 0 });
    ctx.json(response, { version: ARTIFACTS_API_VERSION, removed: true, artifactId });
    return true;
  }
  return false;
}
