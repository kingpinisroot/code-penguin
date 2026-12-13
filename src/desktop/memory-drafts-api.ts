// PENGUIN: Memory Draft routes. See src/desktop/MEMORY_DRAFTS_CONTRACT.md.
//
//   GET  /api/memory/drafts?projectId=&status=      list a project's drafts
//   GET  /api/memory/drafts/:id?projectId=          read one draft
//   POST /api/memory/drafts/:id/accept              write it as a new memory note
//   POST /api/memory/drafts/:id/dismiss             dismiss it
//
// Only these user routes can accept a draft; the agent can only propose.
import type { IncomingMessage, ServerResponse } from "node:http";
import { MEMORY_DRAFT_LIMITS, MEMORY_DRAFTS_API_VERSION, draftContent, noteName, type MemoryDraft, type MemoryDraftStore, type MemoryDraftStatus } from "./memory-drafts.js";
import { RequestError, record } from "./request.js";

export interface MemoryDraftProject {
  id: string;
  /** Workspace drafts are bound to (null: project without a folder). */
  workspace: string | null;
  /** Create a note; must reject an existing name with an EEXIST error. Returns the note's path. */
  createNote(name: string, content: string): Promise<string>;
  /** Existing note names, for conflict suggestions. */
  noteNames(): Promise<string[]>;
}

export interface MemoryDraftRouteContext {
  store: MemoryDraftStore;
  project(id: string | null): MemoryDraftProject;
  body(request: IncomingMessage): Promise<Record<string, unknown>>;
  json(response: ServerResponse, value: unknown, status?: number): void;
  /** Writes to project memory need the installed desktop app. */
  canWrite: boolean;
  /** Serialize with other configuration writes in this window. */
  exclusive<T>(action: () => Promise<T>): Promise<T>;
  changed(projectId: string, action: "accepted" | "dismissed", draft: MemoryDraft): void;
}

const ROUTE = /^\/api\/memory\/drafts(?:\/([^/]+)(?:\/(accept|dismiss))?)?$/;
const NOTE_NAME = /^[a-z0-9][a-z0-9-]{0,62}\.md$/;
const STATUSES = new Set(["pending", "accepted", "dismissed"]);

/** A draft as the renderer sees it: `stale` drafts can no longer be accepted. */
export function draftView(draft: MemoryDraft, workspace: string | null) {
  const stale = draft.status === "pending" && draft.workspace !== workspace;
  return { ...draft, stale, ...(stale ? { staleReason: "workspace_changed" } : {}) };
}

function onlyKeys(input: Record<string, unknown>, keys: string[]) {
  const extra = Object.keys(input).find((key) => !keys.includes(key));
  if (extra) throw new RequestError(400, `Unknown field: ${extra.slice(0, 40)}.`, "invalid_parameter", { parameter: extra.slice(0, 40) });
}

function freeName(name: string, taken: Set<string>) {
  const base = name.slice(0, -3);
  for (let index = 2; index < 1000; index++) {
    const candidate = `${base.slice(0, 58)}-${index}.md`;
    if (!taken.has(candidate)) return candidate;
  }
  return undefined;
}

export async function handleMemoryDraftRoute(request: IncomingMessage, response: ServerResponse, url: URL,
  ctx: MemoryDraftRouteContext): Promise<boolean> {
  const match = url.pathname.match(ROUTE);
  if (!match) return false;
  const [, draftId, action] = match;
  const method = request.method ?? "GET";
  if (method === "GET" && !action) {
    const project = ctx.project(url.searchParams.get("projectId"));
    if (!draftId) {
      const status = url.searchParams.get("status");
      if (status !== null && !STATUSES.has(status)) {
        throw new RequestError(400, "status must be pending, accepted or dismissed.", "invalid_parameter", { parameter: "status" });
      }
      const all = await ctx.store.list(project.id);
      const drafts = status ? all.filter((draft) => draft.status === status) : all;
      const counts = { pending: 0, accepted: 0, dismissed: 0 };
      for (const draft of all) counts[draft.status] += 1;
      ctx.json(response, { version: MEMORY_DRAFTS_API_VERSION, projectId: project.id,
        drafts: drafts.map((draft) => draftView(draft, project.workspace)),
        pending: counts.pending, counts, limits: { ...MEMORY_DRAFT_LIMITS } });
    } else {
      ctx.json(response, { version: MEMORY_DRAFTS_API_VERSION, draft: draftView(await ctx.store.get(project.id, draftId), project.workspace) });
    }
    return true;
  }
  if (method !== "POST" || !draftId || !action) return false;
  const input = record(await ctx.body(request));
  if (input.projectId !== undefined && typeof input.projectId !== "string") {
    throw new RequestError(400, "Invalid project ID.", "invalid_parameter", { parameter: "projectId" });
  }
  const project = ctx.project((input.projectId as string | undefined) ?? null);
  if (action === "dismiss") {
    onlyKeys(input, ["projectId"]);
    const draft = await ctx.exclusive(() => ctx.store.dismiss(project.id, draftId));
    ctx.changed(project.id, "dismissed", draft);
    ctx.json(response, { version: MEMORY_DRAFTS_API_VERSION, draft: draftView(draft, project.workspace) });
    return true;
  }
  onlyKeys(input, ["projectId", "name", "content"]);
  if (!ctx.canWrite) throw new RequestError(409, "Open Code Penguin desktop to save project notes.", "desktop_required");
  if (input.name !== undefined && (typeof input.name !== "string" || !NOTE_NAME.test(input.name))) {
    throw new RequestError(400, "Use a lowercase filename ending in .md, such as build-commands.md.", "invalid_note_name", { parameter: "name" });
  }
  // The user may edit the note before accepting; the edit has the note size limit of the draft.
  const edited = input.content === undefined ? undefined : draftContent(input.content);
  const draft = await ctx.exclusive(() => ctx.store.accept(project.id, draftId, project.workspace, async (pending) => {
    const name = (input.name as string | undefined) ?? noteName(pending.title);
    try {
      return { name, path: await project.createNote(name, edited ?? pending.content) };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const suggestion = freeName(name, new Set(await project.noteNames().catch(() => [])));
      throw new RequestError(409, `Project memory already has a note named ${name}. Choose another name.`, "memory_conflict",
        { name, ...(suggestion ? { suggestion } : {}) });
    }
  }));
  ctx.changed(project.id, "accepted", draft);
  ctx.json(response, { version: MEMORY_DRAFTS_API_VERSION, draft: draftView(draft, project.workspace), note: draft.acceptedAs });
  return true;
}
