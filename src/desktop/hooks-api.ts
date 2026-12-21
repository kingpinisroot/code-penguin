/**
 * Hook management for the desktop app: one list over every source (all
 * projects, this project, penguin.json, plugins) and edits of the two the user
 * owns here. Commands can hold secrets, so lists never contain them; only
 * GET /api/hooks/:id returns one, and never a plugin's.
 *
 * Project hooks live in the project's own settings file and run only while its
 * folder is trusted. Saving one never grants trust, and an untrusted project's
 * hook cannot be moved to the list that runs everywhere.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { storedHook, type HookDef } from "../config/index.js";
import { HOOK_EVENTS, type HookEvent } from "../hooks/index.js";
import { isSafeHookMatcher } from "../hooks/manager.js";
import { hookId, withPluginHooks, type HookScope, type HookSource, type ResolvedCapability } from "../runtime/capabilities.js";
import type { InstalledPlugin } from "../plugins/index.js";
import { integrationStatus, REASON_LABELS, type IntegrationReason, type IntegrationStatus } from "./integrations.js";
import { record, RequestError } from "./request.js";

const ROUTE = /^\/api\/hooks(?:\/([^/]+))?$/;
const MAX_HOOKS = 64;
const HOOK_NAME_CHARS = 80;

export interface HookItem {
  id: string;
  event: string;
  claudeEvent?: string;
  matcher?: string;
  name?: string;
  timeoutMs?: number;
  scope: HookScope;
  source: string;
  pluginId?: string;
  editable: boolean;
  toggleable: boolean;
  /** Runs in the Penguin runtime from the next run. */
  enabled: boolean;
  status: IntegrationStatus;
  reason?: IntegrationReason;
  reasonLabel?: string;
}

/** A hook without its command or environment. */
export function hookSummary(hook: HookSource["hook"]) {
  return {
    id: hookId(hook), event: hook.event,
    ...(typeof hook.claudeEvent === "string" ? { claudeEvent: hook.claudeEvent } : {}),
    ...(typeof hook.matcher === "string" && hook.matcher ? { matcher: hook.matcher } : {}),
    ...(typeof hook.name === "string" && hook.name.trim() ? { name: hook.name.trim().slice(0, HOOK_NAME_CHARS) } : {}),
    ...(typeof hook.timeoutMs === "number" ? { timeoutMs: hook.timeoutMs } : {}),
  };
}

/** Every known hook, active or not, in the order of the capability inventory. */
export function hookItems(resolved: readonly ResolvedCapability[], sources: readonly HookSource[], installed: readonly InstalledPlugin[]): HookItem[] {
  const entries = new Map(resolved.filter(({ type }) => type === "hook").map((entry) => [entry.id, entry]));
  return withPluginHooks(sources, installed).flatMap(({ hook, scope }): HookItem[] => {
    const summary = hookSummary(hook);
    const entry = entries.get(summary.id);
    if (!entry) return [];
    entries.delete(summary.id);
    const { status, reason } = integrationStatus(entry);
    return [{
      ...summary, scope, source: entry.source, ...(entry.pluginId ? { pluginId: entry.pluginId } : {}),
      editable: scope === "global" || scope === "project", toggleable: entry.toggleable, enabled: entry.state === "active",
      status, ...(reason ? { reason, reasonLabel: REASON_LABELS[reason] } : {}),
    }];
  });
}

const invalid = (message: string): never => { throw new RequestError(400, message, "invalid_hook"); };

/** Validate a hook from the user. */
export function hookInput(input: Record<string, unknown>): HookDef {
  if (!HOOK_EVENTS.includes(input.event as HookEvent)) invalid("Choose a valid hook event.");
  const command = typeof input.command === "string" ? input.command.trim() : "";
  if (!command || command.length > 4000 || command.includes("\0")) invalid("Enter a shell command of up to 4,000 characters for the hook.");
  const matcher = input.matcher === undefined || input.matcher === null ? "" : input.matcher;
  if (typeof matcher !== "string" || matcher.trim().length > 200) return invalid("Matchers have up to 200 characters.");
  if (matcher.trim() && !isSafeHookMatcher(matcher.trim())) invalid("Use a simpler matcher: this pattern is invalid or could take too long to match.");
  const timeoutMs = input.timeoutMs === undefined || input.timeoutMs === null || input.timeoutMs === "" ? 5000
    : typeof input.timeoutMs === "string" || typeof input.timeoutMs === "number" ? Number(input.timeoutMs) : NaN;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 50 || timeoutMs > 60_000) invalid("Timeout must be between 50 and 60000 ms.");
  const name = input.name === undefined || input.name === null ? "" : input.name;
  if (typeof name !== "string" || name.trim().length > HOOK_NAME_CHARS || /[\u0000-\u001f\u007f]/.test(name.trim())) {
    invalid(`Hook names have up to ${HOOK_NAME_CHARS} characters on one line.`);
  }
  return { event: input.event as HookEvent, command, ...(matcher.trim() ? { matcher: matcher.trim() } : {}),
    ...((name as string).trim() ? { name: (name as string).trim() } : {}), timeoutMs };
}

const indexOfHook = (hooks: readonly unknown[], id: string) => hooks.findIndex((item) => {
  const hook = storedHook(item);
  return Boolean(hook && hookId(hook) === id);
});

/** Replace (`id` and `hook`), add (`hook`) or remove (`id`) one hook of a stored list. Other entries stay as they are. */
export function changeHooks(hooks: readonly unknown[], id: string | undefined, hook?: HookDef): unknown[] {
  const next = [...hooks];
  const index = id === undefined ? -1 : indexOfHook(next, id);
  if (id !== undefined && index < 0) throw new RequestError(404, "This hook no longer exists.", "hook_not_found");
  if (!hook) {
    next.splice(index, 1);
    return next;
  }
  const same = indexOfHook(next, hookId(hook));
  if (same >= 0 && same !== index) throw new RequestError(409, "A hook already uses this event, command and matcher.", "hook_exists");
  if (index < 0) {
    if (next.length >= MAX_HOOKS) invalid(`Keep up to ${MAX_HOOKS} hooks in one place.`);
    next.push(hook);
  } else {
    const { matcher: _matcher, name: _name, ...kept } = next[index] as HookDef;
    next[index] = { ...kept, ...hook };
  }
  return next;
}

/**
 * Apply a `hook` or `removeHook` settings change to the global list of the
 * desktop preferences. Only that list is read, so hooks of a project or of
 * penguin.json are never copied into it.
 */
export function updateGlobalHooks(hooks: readonly HookDef[] | undefined, update: Record<string, unknown>): HookDef[] {
  const list = hooks ?? [];
  const find = (value: unknown) => {
    const { event, command, matcher } = record(value);
    return list.find((item) => item.event === event && item.command === (typeof command === "string" ? command.trim() : command) &&
      // Older clients name a hook by event and command only.
      (matcher === undefined || (item.matcher ?? "") === matcher));
  };
  if (update.kind === "removeHook") {
    const current = find(update);
    return current ? changeHooks(list, hookId(current)) as HookDef[] : [...list];
  }
  const hook = hookInput(update);
  const previous = update.previous ? find(update.previous) : undefined;
  if (update.previous && !previous) throw new RequestError(404, "This hook no longer exists.", "hook_not_found");
  const replaced = previous ?? list.find((item) => hookId(item) === hookId(hook));
  return changeHooks(list, replaced && hookId(replaced), hook) as HookDef[];
}

export interface HookView {
  projectId: string;
  workspace: string;
  /** The project's folder; null when it has none, so it cannot hold hooks. */
  folder: string | null;
  trusted: boolean;
  items: HookItem[];
  sources: readonly HookSource[];
  global: readonly HookDef[];
}

export interface HookRouteContext {
  view(projectId: string | undefined): Promise<HookView>;
  body(request: IncomingMessage): Promise<Record<string, unknown>>;
  json(response: ServerResponse, value: unknown, status?: number): void;
  exclusive<T>(action: () => Promise<T>): Promise<T>;
  nextRun(): Record<string, unknown>;
  /** Absent outside the installed app, which has no global hook list. */
  saveGlobal?(update: Record<string, unknown>, workspace: string): Promise<void>;
  saveProject(folder: string, change: (hooks: unknown[]) => unknown[]): Promise<void>;
  /** Keep every project's on/off choice when an edit changes a hook's ID. */
  carryChoices(from: string, to: string): Promise<void>;
  /** Clear this project's leftover "off" for a hook the user just added. */
  enable(projectId: string, id: string): Promise<void>;
}

export async function handleHookRoute(request: IncomingMessage, response: ServerResponse, url: URL, ctx: HookRouteContext): Promise<boolean> {
  const match = url.pathname.match(ROUTE);
  if (!match) return false;
  const method = request.method ?? "GET";
  let id: string | undefined;
  try { id = match[1] === undefined ? undefined : decodeURIComponent(match[1]); }
  catch { throw new RequestError(404, "This hook no longer exists.", "hook_not_found"); }
  if (!(id === undefined ? ["GET", "POST"] : ["GET", "PATCH", "DELETE"]).includes(method)) return false;

  const input = method === "POST" || method === "PATCH" ? record(await ctx.body(request)) : {};
  const projectId = input.projectId ?? url.searchParams.get("projectId") ?? undefined;
  if (projectId !== undefined && typeof projectId !== "string") throw new RequestError(400, "Invalid project ID.");
  const unknown = Object.keys(input).find((key) => !["projectId", "scope", "event", "command", "matcher", "name", "timeoutMs"].includes(key));
  if (unknown) invalid(`Unknown hook setting: ${unknown.slice(0, 60)}.`);

  const find = (view: HookView) => {
    const item = view.items.find((entry) => entry.id === id);
    if (!item) throw new RequestError(404, "This hook no longer exists.", "hook_not_found");
    return item;
  };
  const definition = (view: HookView) => view.sources.find(({ hook }) => hookId(hook) === id)!.hook;
  const editable = (item: HookItem) => {
    if (!item.editable) {
      throw new RequestError(403, `This hook is managed by ${item.source}. Change it there, or switch it off here.`, "hook_protected", { scope: item.scope });
    }
  };
  const targetScope = (value: unknown): "global" | "project" =>
    value === "global" || value === "project" ? value : invalid("Choose all projects or this project for the hook.");
  const write = {
    global: async (view: HookView, previous: HookDef | undefined, hook: HookDef | undefined) => {
      if (!ctx.saveGlobal) throw new RequestError(409, "Open the installed desktop application to save hooks for all projects.");
      const key = ({ event, command, matcher }: HookDef) => ({ event, command, matcher: matcher ?? "" });
      await ctx.saveGlobal(hook ? { kind: "hook", ...hook, ...(previous ? { previous: key(previous) } : {}) }
        : { kind: "removeHook", ...key(previous!) }, view.workspace);
    },
    project: async (view: HookView, previous: HookDef | undefined, hook: HookDef | undefined) => {
      if (!view.folder) throw new RequestError(409, "This project has no folder to keep hooks in.", "no_workspace");
      await ctx.saveProject(view.folder, (hooks) => changeHooks(hooks, previous && hookId(previous), hook));
    },
  };
  const globalHas = (view: HookView, hook: HookDef) => view.global.some((item) => hookId(item) === hookId(hook));
  const saved = async (nextId: string, status = 200) => {
    const view = await ctx.view(projectId);
    ctx.json(response, { saved: true, hook: view.items.find((item) => item.id === nextId) ?? null, ...ctx.nextRun() }, status);
  };

  if (method === "GET") {
    const view = await ctx.view(projectId);
    if (id === undefined) {
      ctx.json(response, { projectId: view.projectId, workspace: view.workspace, trusted: view.trusted, events: HOOK_EVENTS, hooks: view.items });
      return true;
    }
    const item = find(view);
    if (item.scope === "plugin") editable(item);
    ctx.json(response, { hook: { ...item, command: definition(view).command } });
    return true;
  }
  if (method === "POST") {
    const scope = targetScope(input.scope);
    const hook = hookInput(input);
    await ctx.exclusive(async () => {
      const view = await ctx.view(projectId);
      if (scope === "global" && globalHas(view, hook)) throw new RequestError(409, "A hook already uses this event, command and matcher.", "hook_exists");
      await write[scope](view, undefined, hook);
      await ctx.enable(view.projectId, hookId(hook));
    });
    await saved(hookId(hook), 201);
    return true;
  }
  if (method === "DELETE") {
    await ctx.exclusive(async () => {
      const view = await ctx.view(projectId);
      const item = find(view);
      editable(item);
      await write[item.scope as "global" | "project"](view, definition(view), undefined);
    });
    ctx.json(response, { deleted: true, id, ...ctx.nextRun() });
    return true;
  }
  const nextId = await ctx.exclusive(async () => {
    const view = await ctx.view(projectId);
    const item = find(view);
    editable(item);
    const from = item.scope as "global" | "project";
    const to = input.scope === undefined ? from : targetScope(input.scope);
    if (from === "project" && to === "global" && !view.trusted) {
      throw new RequestError(403, "Trust this project before running its hook in all projects.", "project_untrusted");
    }
    const current = definition(view);
    const { projectId: _projectId, scope: _scope, ...changes } = input;
    const hook = hookInput({ ...current, ...changes });
    const next = hookId(hook);
    if (to === "global" && (from !== to || next !== id) && globalHas(view, hook)) {
      throw new RequestError(409, "A hook already uses this event, command and matcher.", "hook_exists");
    }
    // Choices first: a failure later leaves the old hook and its switch untouched.
    await ctx.carryChoices(id!, next);
    if (from === to) await write[from](view, current, hook);
    else {
      // Add before removing, so a failure in between never loses the hook.
      if (to === "project") {
        if (!view.folder) throw new RequestError(409, "This project has no folder to keep hooks in.", "no_workspace");
        // The project may already have this hook, hidden behind the global copy.
        await ctx.saveProject(view.folder, (hooks) => changeHooks(hooks, indexOfHook(hooks, next) >= 0 ? next : undefined, hook));
      } else await write.global(view, undefined, hook);
      await write[from](view, current, undefined);
    }
    return next;
  });
  await saved(nextId);
  return true;
}
