// PENGUIN: desktop HTTP routes for thread primitives, usage and context
// previews. See docs/ASTRA_HANDOFF_SLICE_A.md for the contract. The existing
// /api/sessions routes are unchanged; these routes are additive.

import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { RequestError } from "./request.js";
import { listedRunEnd } from "../application/runEnds.js";
import { claimSessionRun } from "../application/sessionRunLease.js";
import {
  archiveThread, childThreadIds, compactThreadIdle, deleteThread, forkThread, injectThreadMessage, listThreadPage, readThreadSummaries,
  revertThread, summaryFromHeader, threadPickerDetail, threadUsageBreakdown, ThreadError, updateThreadMetadata, validateMetadataPatch,
  validatePageOptions, THREAD_API_VERSION,
} from "../sessions/threads.js";
import type { Session } from "../sessions/index.js";
import { rateLimitRegistry } from "../usage/rateLimits.js";
import { buildRepoMap, DEFAULT_REPO_MAP_TOKENS, MAX_REPO_MAP_TOKENS } from "../context/repomap.js";
import { loadRules, selectRules } from "../context/rules.js";

export interface ThreadRouteContext {
  penguinHome: string;
  projects: readonly { id: string; workspace: string | null }[];
  /** True while a run or another mutation is in progress in this process. */
  /** True while an exclusive operation runs, or while `sessionId` has an active run. */
  busy(sessionId?: string): boolean;
  /** Run a mutation with the process-wide busy guard held. */
  exclusive<T>(action: () => Promise<T>): Promise<T>;
  /**
   * Stop this window's run if it holds the lease of one of `sessionIds`, wait
   * until it has finished, then run `action` with the busy guard held.
   */
  stopRunThen?<T>(sessionIds: readonly string[], action: () => Promise<T>): Promise<T>;
  /** Called before threads are deleted (sidechats stop); the returned function runs afterwards. */
  beforeDelete?(sessionIds: readonly string[]): Promise<() => void>;
  sessionById(id: string): Promise<Session>;
  body(request: IncomingMessage): Promise<Record<string, unknown>>;
  json(response: ServerResponse, value: unknown, status?: number): void;
  /** Project workspace with the sandbox deny predicate (rejects unknown projects). */
  projectScope(projectId: string | null, sessionId?: string | null): Promise<{ workspace: string; isDenied: (file: string) => boolean; loadInstructionFiles: boolean }>;
  /** Compaction defaults from configuration for the session's project. */
  compactionDefaults(session: Session): Promise<{ keepMessages?: number; focus?: string; idleMinutes?: number }>;
}

const ID = "([a-z0-9][a-z0-9-]{0,127})";
const THREAD = new RegExp(`^/api/threads/${ID}$`, "i");
const THREAD_ACTION = new RegExp(`^/api/threads/${ID}/(preview|usage|fork|revert|inject|compact|read)$`, "i");

function translate(error: unknown): never {
  if (error instanceof ThreadError) throw new RequestError(error.status, error.message, error.code, error.details);
  throw error;
}

function guard(ctx: ThreadRouteContext, sessionId?: string): void {
  if (ctx.busy()) throw new RequestError(409, "Wait for the current operation to finish.", "busy");
  if (sessionId && ctx.busy(sessionId)) throw new RequestError(409, "This conversation has an active run.", "session_busy");
}

function integer(value: unknown, parameter: string, optional = false): number | undefined {
  if (value === undefined && optional) return undefined;
  if (!Number.isInteger(value) || (value as number) < 0) throw new RequestError(400, `Invalid ${parameter}.`, "invalid_parameter", { parameter });
  return value as number;
}

/** Returns true when the route was handled. */
export async function handleThreadRoute(request: IncomingMessage, response: ServerResponse, url: URL, ctx: ThreadRouteContext): Promise<boolean> {
  const { pathname, searchParams } = url;
  try {
    if (pathname === "/api/threads" && request.method === "GET") {
      const options = validatePageOptions(Object.fromEntries(searchParams.entries()));
      const page = await listThreadPage({ ...options, penguinHome: ctx.penguinHome, projects: ctx.projects });
      const items = await Promise.all(page.items.map(async (item) => {
        const runEnd = await listedRunEnd(ctx.penguinHome, item.id);
        return runEnd ? { ...item, runEnd } : item;
      }));
      ctx.json(response, { ...page, items });
      return true;
    }
    if (pathname === "/api/usage/rate-limits" && request.method === "GET") {
      ctx.json(response, { version: THREAD_API_VERSION, providers: rateLimitRegistry.list() });
      return true;
    }
    if (pathname === "/api/context/repo-map" && request.method === "GET") {
      const budgetText = searchParams.get("budget");
      const tokenBudget = budgetText === null ? DEFAULT_REPO_MAP_TOKENS : Number(budgetText);
      if (!Number.isInteger(tokenBudget) || tokenBudget < 64 || tokenBudget > MAX_REPO_MAP_TOKENS) {
        throw new RequestError(400, "Invalid budget.", "invalid_parameter", { parameter: "budget" });
      }
      const scope = await ctx.projectScope(searchParams.get("projectId"), searchParams.get("session"));
      const focus = searchParams.getAll("focus").slice(0, 32).filter((item) => item.length <= 1024);
      const map = await buildRepoMap({ workspace: scope.workspace, tokenBudget, isPathDenied: scope.isDenied, focusPaths: focus });
      const { version: mapVersion, ...rest } = map;
      ctx.json(response, { version: THREAD_API_VERSION, mapVersion, ...rest });
      return true;
    }
    if (pathname === "/api/context/rules" && request.method === "GET") {
      const scope = await ctx.projectScope(searchParams.get("projectId"), searchParams.get("session"));
      const touched = searchParams.getAll("path").slice(0, 64).filter((item) => item.length <= 1024 && !path.isAbsolute(item));
      const rules = await loadRules({ workspace: scope.workspace, penguinHome: ctx.penguinHome, readProject: scope.loadInstructionFiles,
        isPathDenied: scope.isDenied });
      const selection = selectRules(rules, touched);
      const inline = new Set(selection.inline.map((rule) => rule.id));
      ctx.json(response, {
        version: THREAD_API_VERSION,
        rules: rules.map(({ body, ...rule }) => ({ ...rule, bytes: Buffer.byteLength(body), active: inline.has(rule.id),
          omitted: selection.omitted.includes(rule.id) })),
      });
      return true;
    }

    const threadMatch = pathname.match(THREAD);
    if (threadMatch && (request.method === "PATCH" || request.method === "DELETE")) {
      const id = threadMatch[1];
      if (request.method === "DELETE") {
        const descendants = searchParams.get("descendants");
        if (descendants !== "detach" && descendants !== "delete") {
          throw new RequestError(400, "Choose descendants=detach or descendants=delete.", "invalid_parameter", { parameter: "descendants" });
        }
        const stopRun = searchParams.get("stopRun");
        if (stopRun !== null && stopRun !== "true" && stopRun !== "false") {
          throw new RequestError(400, "stopRun must be true or false.", "invalid_parameter", { parameter: "stopRun" });
        }
        const targets = descendants === "delete" ? await deleteTargets(ctx.penguinHome, id) : [id];
        const remove = async () => {
          // Worktrees stay with their branch; the answer names them so the user can find them.
          const worktrees = (await Promise.all(targets.map((target) => ctx.sessionById(target).catch(() => undefined))))
            .flatMap((session) => session?.worktree ? [{ sessionId: session.id, path: session.worktree.path, branch: session.worktree.branch }] : []);
          const after = await ctx.beforeDelete?.(targets);
          try { return { ...await deleteThread({ id, descendants, penguinHome: ctx.penguinHome }), ...(worktrees.length ? { keptWorktrees: worktrees } : {}) }; }
          finally { after?.(); }
        };
        if (stopRun === "true" && ctx.stopRunThen) {
          // Stop and delete: the run in an affected chat ends before anything is removed.
          ctx.json(response, { version: THREAD_API_VERSION, ...await ctx.stopRunThen(targets, remove) });
          return true;
        }
        guard(ctx, id);
        ctx.json(response, { version: THREAD_API_VERSION, ...await ctx.exclusive(remove) });
        return true;
      }
      const input = await ctx.body(request);
      const patch = validateMetadataPatch(input);
      if (input.descendants !== undefined && (typeof input.descendants !== "boolean" || patch.archived === undefined)) {
        throw new RequestError(400, "descendants applies to archive changes and must be true or false.", "invalid_parameter", { parameter: "descendants" });
      }
      // Title, pin, tag and read changes only rewrite the header under the
      // session file lock, which also serializes transcript appends, so they
      // stay available while a run is active. Archiving stays exclusive.
      if (patch.archived !== undefined) guard(ctx, id);
      const session = await ctx.sessionById(id);
      const updated = patch.archived === undefined ? (await updateThreadMetadata(session, patch), [id]) : await ctx.exclusive(async () => {
        const { archived, ...rest } = patch;
        const result = archived === undefined ? [id]
          : (await archiveThread({ id, archived, includeDescendants: input.descendants === true, penguinHome: ctx.penguinHome })).updated;
        if (Object.keys(rest).length) await updateThreadMetadata(session, rest);
        return result;
      });
      const thread = (await readThreadSummaries({ penguinHome: ctx.penguinHome, projects: ctx.projects })).find((summary) => summary.id === id);
      ctx.json(response, { version: THREAD_API_VERSION, thread, updated });
      return true;
    }

    const action = pathname.match(THREAD_ACTION);
    if (!action) return false;
    const [, id, verb] = action;
    if (request.method === "GET" && (verb === "preview" || verb === "usage")) {
      const session = await ctx.sessionById(id);
      if (verb === "usage") {
        ctx.json(response, threadUsageBreakdown(session.events));
        return true;
      }
      const summaries = await readThreadSummaries({ penguinHome: ctx.penguinHome, projects: ctx.projects });
      const summary = summaries.find((item) => item.id === id);
      if (!summary) throw new RequestError(404, "Session not found.");
      ctx.json(response, threadPickerDetail(session, summary, childThreadIds(id, summaries)));
      return true;
    }
    if (request.method !== "POST") return false;
    // Read receipts only touch the header, like metadata patches.
    if (verb !== "read") guard(ctx, verb === "fork" ? undefined : id);
    const input = await ctx.body(request);
    const session = await ctx.sessionById(id);
    switch (verb) {
      case "read": {
        if (input.unread !== undefined && typeof input.unread !== "boolean") {
          throw new RequestError(400, "unread must be true or false.", "invalid_parameter", { parameter: "unread" });
        }
        const header = await updateThreadMetadata(session, { read: input.unread !== true });
        ctx.json(response, { version: THREAD_API_VERSION, thread: summaryFromHeader(id, header, ctx.projects) });
        return true;
      }
      case "fork": {
        const eventIndex = integer(input.eventIndex, "eventIndex", true);
        if (input.title !== undefined && (typeof input.title !== "string" || !input.title.trim() || input.title.length > 100)) {
          throw new RequestError(400, "Enter a chat name under 100 characters.", "invalid_parameter", { parameter: "title" });
        }
        if (input.checkpointId !== undefined && typeof input.checkpointId !== "string") {
          throw new RequestError(400, "Invalid checkpoint ID.", "invalid_parameter", { parameter: "checkpointId" });
        }
        const branch = await ctx.exclusive(() => forkThread(session, {
          penguinHome: ctx.penguinHome, eventIndex, title: typeof input.title === "string" ? input.title.trim() : undefined,
          checkpointId: input.checkpointId as string | undefined,
        }));
        const summary = (await readThreadSummaries({ penguinHome: ctx.penguinHome, projects: ctx.projects })).find((item) => item.id === branch.id);
        ctx.json(response, { version: THREAD_API_VERSION, thread: summary }, 201);
        return true;
      }
      case "revert": {
        const eventIndex = integer(input.eventIndex, "eventIndex")!;
        const result = await ctx.exclusive(() => withLease(ctx, session, () => revertThread(session, eventIndex)));
        ctx.json(response, { version: THREAD_API_VERSION, ...result });
        return true;
      }
      case "inject": {
        const result = await ctx.exclusive(() => withLease(ctx, session, () => injectThreadMessage(session, {
          role: input.role as "user" | "assistant", content: input.content as string, source: "api",
        })));
        ctx.json(response, { version: THREAD_API_VERSION, ...result }, 201);
        return true;
      }
      case "compact": {
        if (input.force !== undefined && typeof input.force !== "boolean") {
          throw new RequestError(400, "force must be true or false.", "invalid_parameter", { parameter: "force" });
        }
        const keepMessages = integer(input.keepMessages, "keepMessages", true);
        if (input.focus !== undefined && typeof input.focus !== "string") {
          throw new RequestError(400, "focus must be a string.", "invalid_parameter", { parameter: "focus" });
        }
        const defaults = await ctx.compactionDefaults(session);
        const result = await ctx.exclusive(() => compactThreadIdle(session, {
          penguinHome: ctx.penguinHome, keepMessages: keepMessages ?? defaults.keepMessages, idleMinutes: defaults.idleMinutes,
          focus: (input.focus as string | undefined) ?? defaults.focus, force: input.force === true,
        }));
        ctx.json(response, { version: THREAD_API_VERSION, ...result });
        return true;
      }
    }
    return false;
  } catch (error) {
    translate(error);
  }
}

/** The chat and every descendant branch. */
async function deleteTargets(penguinHome: string, id: string): Promise<string[]> {
  const summaries = await readThreadSummaries({ penguinHome });
  const targets = [id];
  for (let index = 0; index < targets.length && targets.length <= summaries.length; index++) {
    for (const child of childThreadIds(targets[index], summaries)) if (!targets.includes(child)) targets.push(child);
  }
  return targets;
}

async function withLease<T>(ctx: ThreadRouteContext, session: Session, action: () => Promise<T>): Promise<T> {
  const lease = await claimSessionRun(ctx.penguinHome, session.id, `thread-${Date.now().toString(36)}`);
  if (!lease.acquired) throw new RequestError(409, "This session has an active run.", "session_busy");
  try { return await action(); }
  finally { await lease.release(); }
}
