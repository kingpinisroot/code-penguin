// PENGUIN: Conversation routes: chats, worktrees, attachments, variants, forks, checkpoints, models, runtimes and permissions.
//
//   GET    /api/sessions                              list; POST creates a chat, optionally in its own worktree
//   POST   /api/sessions/:id/worktree/remove          remove a chat's worktree
//   GET    /api/sessions/:id/sources                  the chat's attachments; PUT saves them
//   GET    /api/agents                                recent helper runs of a project
//   POST   /api/sessions/:id/open-workspace           show the chat's folder in the file manager
//   PATCH  /api/sessions/:id/variants                 choose a response variant
//   POST   /api/sessions/:id/(fork|edit)
//   GET    /api/sessions/:id/checkpoints              file checkpoints of the chat's turns
//   GET    /api/checkpoints/:id                       one checkpoint; POST /api/checkpoints/:id/restore
//   GET    /api/sessions/:id/usage                    token usage
//   PATCH  /api/sessions/:id/model-selection          save the chat's model; DELETE resets it
//   GET    /api/sessions/:id/subagents/:subagentId    a helper's transcript
//   POST   /api/sessions/:id/runtime                  continue the chat in another runtime
//   PATCH  /api/sessions/:id/permission               save the chat's permission preset
//   GET    /api/sessions/:id                          also PATCH (rename) and DELETE; GET /api/sessions/:id/export
//
// Artifacts, sidechats and threads have their own modules. POST /api/sessions/:id/regenerate starts a run and stays in runs-api.ts.
import { randomUUID } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { sessionRunOwner } from "../application/sessionRunLease.js";
import type { PenguinConfig } from "../config/index.js";
import { isReasoningMode } from "../llm/reasoning.js";
import type { InstalledPlugin, PluginRegistry } from "../plugins/index.js";
import type { AgentRuntime } from "../runtime/agent.js";
import { defaultRuntime, runtimeFor } from "../runtime/registry.js";
import { createRuntimeSandbox } from "../sandbox/manager.js";
import { appendRuntimeSegment, appendSessionEvent, chatSettings, createSession, deleteSession, editSessionMessage, exportSessionMarkdown,
  listSessions, loadSession, recordCheckpointRestore, redactSecretsInString, renameSession, runtimeLink, selectResponseVariant,
  setSessionWorktree, summarizeTokenUsage, updateSessionAttachments, type ChatSettings, type Session, type SessionWorktree } from "../sessions/index.js";
import { validSubagentId, type SubagentTranscriptStore } from "../subagents/transcript.js";
import { conversationActivity } from "./activity.js";
import { chatTimeline } from "./chat.js";
import { openHandoff, prepareHandoff } from "./handoff.js";
import { resolveUtilityTarget } from "./utility-model.js";
import { bodyOf, HOST_CALL_LIMITS, json, withDeadline } from "./http-core.js";
import { markPastedImagesUsed } from "./pasted-images.js";
import { isPermissionPreset, requiresFullAccessConfirmation, resolveEffectiveAccess } from "./permissions.js";
import { normalizeSources, type DesktopProject } from "./projects-api.js";
import { modelEnabled } from "./providers.js";
import { RequestError, record } from "./request.js";
import type { RunRegistry } from "./run-registry.js";
import type { prepareRuntimeMcp } from "./runtime-mcp.js";
import { activePermissionPreset, assertModelSelection, modelSelection, parseRuntimeSelection, permissionFallback, planRuntimeTurn } from "./runtime-plan.js";
import type { SecretVault } from "./secret-vault.js";
import type { DesktopPreferences } from "./server.js";
import type { SidechatManager } from "./sidechat.js";
import { parseCheckpointRestore, WorkbenchError, type TurnCheckpointStore, type WorkbenchScope } from "./workbench.js";
import { createWorktree, discardNewWorktree, removeWorktree } from "./worktrees.js";

export interface SessionRouteContext {
  settings: {
    openWorkspaceFolder?: (directory: string) => Promise<void>;
    preferences?: { key(id: string): Promise<string | undefined> };
  };
  /** The launch workspace. */
  workspace: string;
  penguinHome: string;
  /** Lists the launch workspace's chats when no project is named. */
  scope: { workspace: string; penguinHome: string };
  projects: DesktopProject[];
  selectedProjectId?: string;
  pluginRegistry: PluginRegistry;
  runs: RunRegistry;
  sidechats: SidechatManager;
  secretVault: SecretVault;
  subagentTranscripts: SubagentTranscriptStore;
  turnCheckpoints: TurnCheckpointStore;
  /** The window's flag for short exclusive operations. Reads and writes reach the server's own flag. */
  deleting: boolean;
  /** Throws 409 while an exclusive operation or a run of this conversation is active. */
  sessionGuard(sessionId: string): void;
  sessionById(id: string): Promise<Session>;
  /** Takes the conversation's run lease; the result releases it. */
  claimSession(sessionId: string, runId: string): Promise<() => Promise<void>>;
  projectById(id: string): DesktopProject | undefined;
  requireProject(id: string): DesktopProject;
  /** `runPrefs` offers only enabled models, plus the one the chat already selected; `savedPrefs` has all of them. */
  chatContext(requestedProject: unknown, session?: Session): {
    project: { workspace: string | null }; runWorkspace: string; runPrefs: DesktopPreferences; savedPrefs: DesktopPreferences;
  };
  chatConfig(runWorkspace: string, runPrefs: DesktopPreferences): Promise<PenguinConfig>;
  workbenchContext(projectParam: string | null): Promise<{ scope: WorkbenchScope }>;
  trustFor(workspace: string): Promise<boolean>;
  settingsTrusted(workspace: string): Promise<boolean>;
  /** Refuses while changed project settings wait for a review (409 trust_review_required). */
  assertReviewed(workspace: string): Promise<boolean>;
  /** CLI flags of a native run in this workspace. */
  runFlags(target: string): Promise<string[]>;
  /** Runs one Git write after the previous one of the same repository folder. */
  serialGitWrite<T>(folder: string, write: () => Promise<T>): Promise<T>;
  worktreeView(worktree: SessionWorktree, runWorkspace: string): object;
  /** A chat left its worktree: its streams and preview follow the project folder. */
  chatFolderChanged(sessionId: string, folder: string): void;
  /** The conversation as the renderer sees it. `idle`: the caller holds the chat's lease itself, so no run works in it. */
  sessionPayload(session: Session, idle?: boolean): Promise<object>;
  permissionView(session: Session | undefined, requestedProject?: string): Promise<object>;
  forkConversation(source: Session, eventIndex?: number, requestedTitle?: string): Promise<Session>;
  inventoryFor(config: PenguinConfig, plugins: InstalledPlugin[], cwd: string, preferences: DesktopPreferences): Promise<{
    activeIds(runtime: AgentRuntime): Promise<Set<string>>;
  }>;
  runtimeMcp(runtime: AgentRuntime, ids: Set<string>, cwd: string, servers: PenguinConfig["mcpServers"],
    unavailable: (name: string, reason?: string) => void): ReturnType<typeof prepareRuntimeMcp>;
}

/** Paths this module may answer. Like the session ID patterns behind it, this ignores case. */
export const SESSION_ROUTES = /^\/api\/(?:sessions|agents|checkpoints)(?:\/|$)/i;

export function desktopChatSettings(events: Session["events"], prefs: DesktopPreferences): ChatSettings {
  const saved = chatSettings(events);
  const model = saved.model;
  if (model?.provider.startsWith("profile-") &&
      !prefs.providers?.some(({ id, models }) => id === model.provider && models.includes(model.model))) {
    saved.model = null;
  }
  return saved;
}

/** Refuse a new choice of a disabled model with a reason, before the generic "not in the list" check. */
export function assertModelEnabled(prefs: DesktopPreferences, provider: unknown, model: unknown): void {
  const profile = prefs.providers?.find(({ id }) => id === provider);
  if (profile && typeof model === "string" && profile.models.includes(model) && !modelEnabled(profile, model)) {
    throw new RequestError(409, "This model is disabled. Enable it in the model settings or choose another model.", "model_disabled", { provider: profile.id, model });
  }
}

export async function handleSessionRoute(request: IncomingMessage, response: ServerResponse, url: URL,
  ctx: SessionRouteContext): Promise<boolean> {
  const { settings, workspace, penguinHome, scope, projects, selectedProjectId, pluginRegistry, runs, sidechats, secretVault,
    subagentTranscripts, turnCheckpoints, sessionGuard, sessionById, claimSession, projectById, requireProject, chatContext, chatConfig,
    workbenchContext, trustFor, settingsTrusted, assertReviewed, runFlags, serialGitWrite, worktreeView, chatFolderChanged, sessionPayload, permissionView,
    forkConversation, inventoryFor, runtimeMcp } = ctx;
  const { pathname, searchParams } = url;
  if (request.method === "GET" && pathname === "/api/sessions") {
    const projectId = searchParams.get("projectId");
    json(response, await listSessions(projectId ? { penguinHome, projectId, projects } : scope));
    return true;
  }
  if (request.method === "POST" && pathname === "/api/sessions") {
    const input = await bodyOf(request);
    // A new conversation can open while other conversations run (Ctrl+N).
    if (ctx.deleting) throw new RequestError(409, "Wait for the current operation to finish.", "busy");
    const explicitTitle = typeof input.title === "string" && input.title.trim() ? input.title.trim().slice(0, 100) : undefined;
    const title = explicitTitle ?? "New chat";
    const titleSource = explicitTitle && explicitTitle !== "New chat" ? "user" : "default";
    const model = typeof input.model === "string" ? input.model.slice(0, 200) : "";
    const projectId = typeof input.projectId === "string" ? input.projectId : selectedProjectId ?? "";
    const project = requireProject(projectId);
    const sessionWorkspace = project.workspace ?? workspace;
    if (input.worktree !== undefined && typeof input.worktree !== "boolean") {
      throw new RequestError(400, "worktree must be true or false.", "invalid_parameter", { parameter: "worktree" });
    }
    if (input.worktreeBase !== undefined && (input.worktree !== true || typeof input.worktreeBase !== "string")) {
      throw new RequestError(400, "worktreeBase names a branch for a worktree chat.", "invalid_parameter", { parameter: "worktreeBase" });
    }
    if (input.worktree === true && !project.workspace) {
      throw new WorkbenchError(409, "worktree_unsupported", "Choose a project folder before starting a worktree chat.");
    }
    const attachments = input.attachments === undefined ? [] : await normalizeSources(input.attachments, 16, 1024);
    const session = await createSession({ workspace: sessionWorkspace, penguinHome, title, titleSource, model, projectId, attachments });
    if (input.worktree === true) {
      // The chat exists first, so its ID names the folder and branch; it is removed again if Git fails.
      try {
        const { scope } = await workbenchContext(projectId);
        const trusted = await trustFor(scope.workspace);
        // Folders of deleted chats stay on disk but do not count towards the limit.
        const live = (chatId: string) => loadSession({ id: chatId, penguinHome })
          .then(() => true, (error: NodeJS.ErrnoException) => error.code !== "ENOENT");
        const worktree = await serialGitWrite(scope.workspace, () => createWorktree({
          scope: { ...scope, trusted }, projectId, chatId: session.id, base: input.worktreeBase as string | undefined, live }));
        try { await setSessionWorktree(session, worktree); }
        catch (error) {
          // A worktree no chat records would hold a branch and a slot: nothing in it is the user's work yet.
          await serialGitWrite(scope.workspace, () => discardNewWorktree({ ...scope, trusted }, projectId, session.id)).catch(() => undefined);
          throw error;
        }
      } catch (error) {
        await deleteSession({ id: session.id, penguinHome }).catch(() => undefined);
        throw error;
      }
    }
    await markPastedImagesUsed(attachments.map((source) => source.path));
    json(response, { id: session.id, projectId, workspace: session.workspace, attachments: session.attachments,
      ...(session.worktree ? { worktree: worktreeView(session.worktree, session.workspace) } : {}) }, 201);
    return true;
  }
  const worktreeRoute = pathname.match(/^\/api\/sessions\/([a-z0-9][a-z0-9-]{0,127})\/worktree\/remove$/i);
  if (worktreeRoute && request.method === "POST") {
    const input = await bodyOf(request);
    if (input.force !== undefined && typeof input.force !== "boolean") {
      throw new RequestError(400, "force must be true or false.", "invalid_parameter", { parameter: "force" });
    }
    const id = worktreeRoute[1];
    sessionGuard(id);
    let payload: unknown;
    ctx.deleting = true;
    try {
      // The lease keeps a run of this chat (in any window) from starting while its folder goes away.
      const release = await claimSession(id, randomUUID());
      try {
        const session = await sessionById(id);
        const worktree = session.worktree;
        if (!worktree) throw new WorkbenchError(409, "worktree_failed", "This chat has no worktree.");
        const project = session.projectId ? projectById(session.projectId) : undefined;
        if (!project?.workspace) throw new WorkbenchError(409, "worktree_failed", "The chat's project folder is gone, so Git cannot remove its worktree.");
        const { scope } = await workbenchContext(project.id);
        const trusted = await trustFor(scope.workspace);
        // Queue on the worktree too, so no Git write in it runs while its folder goes away.
        const result = await serialGitWrite(worktree.path, () => serialGitWrite(scope.workspace, () => removeWorktree({
          scope: { ...scope, trusted }, projectId: project.id, chatId: id, force: input.force === true })));
        await setSessionWorktree(session, undefined, project.workspace);
        chatFolderChanged(id, worktree.path);
        payload = { ...result, session: await sessionPayload(session, true) };
      } finally { await release(); }
    } finally { ctx.deleting = false; }
    json(response, payload);
    return true;
  }
  const sourcesRoute = pathname.match(/^\/api\/sessions\/([a-z0-9][a-z0-9-]{0,127})\/sources$/i);
  if (sourcesRoute) {
    const [, id] = sourcesRoute;
    const session = await sessionById(id);
    if (request.method === "GET") {
      json(response, { attachments: session.attachments });
      return true;
    }
    if (request.method === "PUT") {
      sessionGuard(session.id);
      const update = await bodyOf(request);
      const attachments = await normalizeSources(update.attachments, 16, 1024);
      ctx.deleting = true;
      try { await updateSessionAttachments(session, attachments); }
      finally { ctx.deleting = false; }
      await markPastedImagesUsed(attachments.map((source) => source.path));
      json(response, { attachments });
      return true;
    }
  }
  if (request.method === "GET" && pathname === "/api/agents") {
    const projectId = searchParams.get("projectId") ?? selectedProjectId;
    const sessions = projectId ? (await listSessions({ penguinHome, projectId, projects })).slice(0, 25) : [];
    const history = [];
    for (const meta of sessions) {
      const session = await sessionById(meta.id).catch(() => undefined);
      if (!session) continue;
      const queue: Array<{ name: string; args: Record<string, unknown> }> = [];
      for (const event of session.events) {
        if (event.role === "assistant") queue.splice(0, queue.length, ...(event.tool_calls ?? []));
        if (event.role !== "tool") continue;
        const call = queue.shift();
        if (call?.name !== "task") continue;
        try {
          const result = JSON.parse(event.content ?? "");
          if (result.agent) history.push({ ...result, prompt: call.args.prompt, session: meta.id, title: meta.title, at: event.timestamp });
        } catch { /* Older tool results can be plain text. */ }
      }
    }
    json(response, history.sort((a, b) => b.at.localeCompare(a.at)).slice(0, 60));
    return true;
  }
  const workspaceRoute = pathname.match(/^\/api\/sessions\/([a-z0-9][a-z0-9-]{0,127})\/open-workspace$/i);
  if (workspaceRoute && request.method === "POST") {
    const session = await sessionById(workspaceRoute[1]);
    if (!settings.openWorkspaceFolder) throw new RequestError(501, "Open Workspace Folder is available in the installed desktop application.");
    const { runWorkspace } = chatContext(undefined, session);
    const directory = await realpath(runWorkspace).catch(() => undefined);
    if (!directory || !(await stat(directory).catch(() => undefined))?.isDirectory()) {
      throw new RequestError(404, "The chat workspace folder is unavailable.");
    }
    await withDeadline(settings.openWorkspaceFolder(directory), HOST_CALL_LIMITS.openFolderMs,
      "The file manager did not open the folder in time.");
    json(response, { opened: true });
    return true;
  }
  const variantRoute = pathname.match(/^\/api\/sessions\/([a-z0-9][a-z0-9-]{0,127})\/variants$/i);
  if (variantRoute && request.method === "PATCH") {
    const { eventIndex, variant } = await bodyOf(request);
    if (!Number.isInteger(eventIndex) || !Number.isInteger(variant)) throw new RequestError(400, "Choose a response variant.");
    sessionGuard(variantRoute[1]);
    ctx.deleting = true;
    try {
      const session = await sessionById(variantRoute[1]);
      if (Number(eventIndex) < (runtimeLink(session.events)?.startEventIndex ?? 0)) {
        throw new RequestError(400, "Previous segments are read-only.");
      }
      if (!await selectResponseVariant(session, Number(eventIndex), Number(variant))) {
        throw new RequestError(404, "Response variant not found.");
      }
      json(response, await sessionPayload(session));
    } finally { ctx.deleting = false; }
    return true;
  }
  const branchRoute = pathname.match(/^\/api\/sessions\/([a-z0-9][a-z0-9-]{0,127})\/(fork|edit)$/i);
  if (branchRoute && request.method === "POST") {
    sessionGuard(branchRoute[1]);
    const [, id, action] = branchRoute;
    const input = await bodyOf(request);
    const source = await sessionById(id);
    if (runtimeLink(source.events)) throw new RequestError(400, "Change this conversation in its original runtime.");
    const wholeChat = action === "fork" && input.eventIndex === undefined;
    const index = input.eventIndex as number;
    const selectedEvent = source.events[index];
    if (!wholeChat && (!Number.isInteger(index) || selectedEvent?.responseVariant || selectedEvent?.role !== selectedEvent?.type ||
        (selectedEvent?.type !== "user" && selectedEvent?.type !== "assistant"))) {
      throw new RequestError(400, "Choose a user or assistant message event index.");
    }
    if (action === "edit" && selectedEvent?.type !== "user") {
      throw new RequestError(400, "Only your own messages can be edited.");
    }
    if (action === "edit" && (typeof input.content !== "string" || !input.content.trim() || Buffer.byteLength(input.content) > 48 * 1024)) {
      throw new RequestError(400, "Enter replacement text under 48 KiB.");
    }
    if (input.title !== undefined && (typeof input.title !== "string" || !input.title.trim() || input.title.length > 100)) {
      throw new RequestError(400, "Enter a chat name under 100 characters.");
    }
    if (action === "edit" && Buffer.byteLength(JSON.stringify({
      type: "user", role: "user", content: input.content, command: selectedEvent?.command,
    })) > 64 * 1024 - 128) {
      throw new RequestError(400, "The edited message exceeds the session event limit.");
    }
    sessionGuard(id);
    ctx.deleting = true;
    try {
      if (action === "fork") {
        const branch = await forkConversation(source, wholeChat ? undefined : index,
          typeof input.title === "string" ? input.title.trim() : undefined);
        json(response, { ...await sessionPayload(branch), continueSession: false }, 201);
      } else {
        const release = await claimSession(id, randomUUID());
        try { await editSessionMessage(source, index, input.content as string); }
        finally { await release(); }
        json(response, { ...await sessionPayload(source), continueSession: true });
      }
    } finally { ctx.deleting = false; }
    return true;
  }
  const checkpointsRoute = pathname.match(/^\/api\/sessions\/([a-z0-9][a-z0-9-]{0,127})\/checkpoints$/i);
  if (request.method === "GET" && checkpointsRoute) {
    const session = await sessionById(checkpointsRoute[1]);
    json(response, { checkpoints: await turnCheckpoints.list(session.id, session.events) });
    return true;
  }
  const checkpointRoute = pathname.match(/^\/api\/checkpoints\/([A-Za-z0-9._-]{1,128})(\/restore)?$/);
  if (checkpointRoute && request.method === "GET" && !checkpointRoute[2]) {
    const checkpoint = await turnCheckpoints.find(checkpointRoute[1]);
    json(response, await turnCheckpoints.detail(checkpoint, (await sessionById(checkpoint.sessionId)).events));
    return true;
  }
  if (checkpointRoute && request.method === "POST" && checkpointRoute[2]) {
    const { paths } = parseCheckpointRestore(await bodyOf(request));
    const { sessionId } = await turnCheckpoints.find(checkpointRoute[1]);
    sessionGuard(sessionId);
    let payload: unknown;
    ctx.deleting = true;
    try {
      // The lease keeps a run of this conversation (in any window) from editing the same files meanwhile.
      const release = await claimSession(sessionId, randomUUID());
      try {
        const session = await sessionById(sessionId);
        const checkpoint = await turnCheckpoints.find(checkpointRoute[1]);
        const { runWorkspace, runPrefs } = chatContext(undefined, session);
        const config = await chatConfig(runWorkspace, runPrefs);
        const sandbox = createRuntimeSandbox(config.sandbox, runWorkspace, penguinHome, false, "workspace-write");
        const result = await turnCheckpoints.restore(checkpoint, { workspace: runWorkspace, paths,
          isDenied: (file) => sandbox.isToolPathDenied(file), assertWritable: (file) => void sandbox.validateWorkspacePath(file) });
        if (result.restored.length) {
          try { await recordCheckpointRestore(session, checkpoint, result); }
          catch {
            throw new RequestError(500, "The files were restored, but the conversation could not record it.", "audit_failed", { ...result });
          }
        }
        payload = { ...result, session: await sessionPayload(session, true) };
      } finally { await release(); }
    } finally { ctx.deleting = false; }
    // Answered once the lease is free, so an immediate next restore is not refused as busy.
    json(response, payload);
    return true;
  }
  const usageRoute = pathname.match(/^\/api\/sessions\/([a-z0-9][a-z0-9-]{0,127})\/usage$/i);
  if (request.method === "GET" && usageRoute) {
    const session = await sessionById(usageRoute[1]);
    json(response, { tokenUsage: summarizeTokenUsage(session.events) });
    return true;
  }
  const modelSelectionRoute = pathname.match(/^\/api\/sessions\/([a-z0-9][a-z0-9-]{0,127})\/model-selection$/i);
  if ((request.method === "DELETE" || request.method === "PATCH") && modelSelectionRoute) {
    const selection = request.method === "PATCH" ? await bodyOf(request) : undefined;
    sessionGuard(modelSelectionRoute[1]);
    let payload: { model: ChatSettings["model"] } | { runtimeSelection: ChatSettings["runtimeSelection"] };
    ctx.deleting = true;
    try {
      const release = await claimSession(modelSelectionRoute[1], randomUUID());
      try {
        const session = await sessionById(modelSelectionRoute[1]);
        const activeRuntimeId = session.runtimeSegments.at(-1)?.runtime ?? defaultRuntime.id;
        const activeRuntime = runtimeFor(activeRuntimeId);
        if (activeRuntimeId === defaultRuntime.id) {
          // Penguin chats save a provider model; a vendor selection belongs to another runtime.
          if (selection && "runtimeSelection" in selection) {
            throw new RequestError(400, "Choose a model from the active runtime.");
          }
          let model: ChatSettings["model"] = null;
          if (selection) {
            if (typeof selection.provider !== "string" || typeof selection.model !== "string") {
              throw new RequestError(400, "Choose a provider and model.");
            }
            const { runPrefs, savedPrefs } = chatContext(undefined, session);
            // Saving the chat's own model again is not a new choice.
            if (!runPrefs.providers?.some(({ id, models }) => id === selection.provider && models.includes(String(selection.model)))) {
              assertModelEnabled(savedPrefs, selection.provider, selection.model);
            }
            assertModelSelection(runPrefs, selection.provider, selection.model);
            model = { provider: selection.provider, model: selection.model };
          }
          await appendSessionEvent(session, { type: "meta", chatSettings: { model } });
          payload = { model };
        } else if (activeRuntime?.session === "vendor") {
          // External runtimes save their own model and reasoning effort.
          let runtimeSelection: ChatSettings["runtimeSelection"] = null;
          if (selection) {
            if (!("runtimeSelection" in selection)) throw new RequestError(400, "Choose a model from the active runtime.");
            runtimeSelection = parseRuntimeSelection(selection.runtimeSelection);
          }
          await appendSessionEvent(session, { type: "meta", chatSettings: { runtimeSelection } });
          payload = { runtimeSelection };
        } else {
          throw new RequestError(400, "Choose a model from the active runtime.");
        }
      } finally { await release(); }
    } finally { ctx.deleting = false; }
    json(response, payload);
    return true;
  }
  const subagentRoute = pathname.match(/^\/api\/sessions\/([a-z0-9][a-z0-9-]{0,127})\/subagents\/([^/]{1,1024})$/i);
  if (subagentRoute && request.method === "GET") {
    // Read-only: a finished helper's saved transcript, revalidated on read.
    // Older chats without a saved file get the timeline's helper details.
    let subagentId = "";
    try { subagentId = decodeURIComponent(subagentRoute[2]); } catch { /* not found below */ }
    const session = await sessionById(subagentRoute[1]);
    const events = session.events.filter((event) => !(event.type === "meta" && event.id === session.id));
    const known = validSubagentId(subagentId)
      ? conversationActivity(chatTimeline(session.id, events), events).subagents.find(({ id }) => id === subagentId) : undefined;
    const saved = validSubagentId(subagentId) ? await subagentTranscripts.read(session.id, subagentId) : undefined;
    if (!known && !saved) throw new RequestError(404, "This helper is not part of this conversation.", "subagent_not_found");
    const runtime = saved?.runtime ?? known?.runtime;
    const runtimeLabel = saved?.runtimeLabel ?? known?.runtimeLabel;
    const model = saved?.model ?? known?.model;
    const provider = saved?.provider ?? known?.provider;
    const delegated = saved?.delegated ?? known?.delegated;
    json(response, { subagent: {
      id: subagentId,
      name: known?.name ?? saved!.name,
      status: known?.status ?? saved!.status,
      task: saved?.task ?? known?.task ?? "",
      taskTruncated: saved ? saved.taskTruncated : known?.taskTruncated === true,
      summary: saved?.summary ?? known?.summary ?? null,
      summaryTruncated: saved ? saved.summaryTruncated : known?.summaryTruncated === true,
      error: saved?.error ?? known?.error ?? null,
      turns: saved?.turns ?? known?.turns ?? null,
      toolsUsed: saved?.toolsUsed ?? known?.toolsUsed ?? [],
      durationMs: saved?.durationMs ?? known?.durationMs ?? null,
      startedAt: saved?.startedAt ?? known?.startedAt ?? null,
      finishedAt: saved?.finishedAt ?? known?.finishedAt ?? null,
      hasTranscript: Boolean(saved),
      truncated: saved?.truncated ?? false,
      entries: saved?.entries ?? [],
      ...(runtime ? { runtime } : {}),
      ...(runtimeLabel ? { runtimeLabel } : {}),
      ...(model ? { model } : {}),
      ...(provider ? { provider } : {}),
      ...(delegated ? { delegated: true } : {}),
    } });
    return true;
  }
  const switchRoute = pathname.match(/^\/api\/sessions\/([a-z0-9][a-z0-9-]{0,127})\/runtime$/i);
  if (switchRoute && request.method === "POST") {
    const input = await bodyOf(request);
    const runtime = runtimeFor(input.runtime);
    if (!runtime) throw new RequestError(400, "Choose a supported runtime.");
    if (ctx.deleting) throw new RequestError(409, "Wait for the current operation to finish.", "busy");
    if (runs.bySession(switchRoute[1])) throw new RequestError(409, "Stop the current turn before switching runtimes.", "session_busy");
    const slot = runs.begin({ id: randomUUID(), kind: "switch", sessionId: switchRoute[1] });
    const { id, abort } = slot;
    response.on("close", () => abort.abort());
    let release: (() => Promise<void>) | undefined;
    try {
      release = await claimSession(switchRoute[1], id);
      const session = await sessionById(switchRoute[1]);
      const previous = runtimeLink(session.events);
      if ((previous?.runtime ?? defaultRuntime.id) === runtime.id) {
        json(response, await sessionPayload(session, true));
        return true;
      }
      const { runPrefs, runWorkspace, project } = chatContext(undefined, session);
      if (runWorkspace !== session.workspace) throw new RequestError(400, "Restore the original workspace before switching.");
      await assertReviewed(runWorkspace);
      const config = await chatConfig(runWorkspace, runPrefs);
      const preset = input.permissionPreset ?? chatSettings(session.events).permissionPreset ?? activePermissionPreset(runPrefs, config);
      const segmentSettings: ChatSettings = {};
      if (runtime.modelSource === "provider" && input.runtimeSelection !== undefined) {
        const { provider, model, effort } = record(input.runtimeSelection);
        const owner = provider ?? modelSelection(config, runPrefs).provider;
        if (typeof owner !== "string" || typeof model !== "string" || (effort !== undefined && !isReasoningMode(effort))) {
          throw new RequestError(400, "Choose a valid provider, model and reasoning effort.");
        }
        assertModelSelection(runPrefs, owner, model);
        segmentSettings.model = { provider: owner, model };
        if (isReasoningMode(effort)) segmentSettings.reasoning = effort;
      }
      const plan = await planRuntimeTurn({ runtime, input: { permissionPreset: preset, confirmFullAccess: input.confirmFullAccess,
        runtimeSelection: input.runtimeSelection, reasoning: segmentSettings.reasoning },
        config, runPrefs, savedChat: segmentSettings, requestedSession: session, runWorkspace,
        workspaceSelected: Boolean(project.workspace), penguinHome, sharedFlags: await runFlags(runWorkspace), attachments: session.attachments,
        readOnlyCommand: false, isChatRun: true, key: settings.preferences?.key });
      if (plan.policy === "full-access" && (input.permissionPreset !== "full-access" || input.confirmFullAccess !== true)) {
        throw new RequestError(400, "Confirm Full Access for the new runtime or select a restricted preset.", "full_access_unconfirmed");
      }
      const inventory = runtime.mcp === "shared-https"
        ? await inventoryFor(config, await pluginRegistry.list(), runWorkspace, runPrefs) : undefined;
      const mcp = inventory
        ? await runtimeMcp(runtime, await inventory.activeIds(runtime), runWorkspace, runPrefs.mcp, () => {})
        : { shared: [], secrets: [] };
      const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(60_000)]);
      const handoff = await prepareHandoff({
        events: session.events, title: session.title, secrets: mcp.secrets,
        utility: resolveUtilityTarget(runPrefs, settings.preferences?.key, "handoffSummary"), signal,
      });
      const opened = await openHandoff(runtime, session.id, runWorkspace, await settingsTrusted(runWorkspace), handoff, plan.runtimeSelection,
        mcp.shared, mcp.secrets, signal);
      signal.throwIfAborted();
      await appendRuntimeSegment(session, { runtime: runtime.id, label: runtime.label, threadId: opened.threadId },
        handoff, { ...segmentSettings, permissionPreset: plan.permissionPreset, runtimeSelection: plan.runtimeSelection,
          runtimeConfiguration: opened.configuration });
      await release();
      release = undefined;
      json(response, await sessionPayload(session));
    } finally {
      try { await release?.(); }
      finally { runs.end(id); }
    }
    return true;
  }
  const permissionRoute = pathname.match(/^\/api\/sessions\/([a-z0-9][a-z0-9-]{0,127})\/permission$/i);
  if (request.method === "PATCH" && permissionRoute) {
    const { preset, confirmFullAccess } = await bodyOf(request);
    if (!isPermissionPreset(preset)) throw new RequestError(400, "Choose a supported permission preset.");
    sessionGuard(permissionRoute[1]);
    ctx.deleting = true;
    try {
      const session = await sessionById(permissionRoute[1]);
      // Compare effective access: `custom` over a sandbox-off fallback is Full Access too.
      const { runPrefs, runWorkspace } = chatContext(undefined, session);
      const config = await chatConfig(runWorkspace, runPrefs);
      const fallback = permissionFallback(runPrefs, config);
      const prevAccess = resolveEffectiveAccess(chatSettings(session.events).permissionPreset ??
        activePermissionPreset(runPrefs, config), fallback);
      const nextAccess = resolveEffectiveAccess(preset, fallback);
      if (requiresFullAccessConfirmation(nextAccess, prevAccess) && confirmFullAccess !== true) {
        throw new RequestError(400, "Confirm Full Access before enabling it for this chat.", "full_access_unconfirmed");
      }
      const release = await claimSession(session.id, randomUUID());
      try { await appendSessionEvent(session, { type: "meta", chatSettings: { permissionPreset: preset } }); }
      finally { await release(); }
      let permissions: Awaited<ReturnType<typeof permissionView>> | undefined;
      try { permissions = await permissionView(await sessionById(session.id)); } catch { permissions = undefined; }
      json(response, { preset, ...(permissions ? { permissions } : {}) });
    } finally { ctx.deleting = false; }
    return true;
  }
  const sessionRoute = pathname.match(/^\/api\/sessions\/([a-z0-9][a-z0-9-]{0,127})(\/export)?$/i);
  if (sessionRoute) {
    const [, id, download] = sessionRoute;
    if (request.method === "GET") {
      const session = await sessionById(id);
      if (download) {
        // loadSession reads one atomically replaced version of the file.
        const running = Boolean(await sessionRunOwner(penguinHome, session.id).catch(() => undefined));
        response.writeHead(200, { "Content-Type": "text/markdown; charset=utf-8" });
        response.end(exportSessionMarkdown(session, { runInProgress: running }));
      } else {
        json(response, await sessionPayload(session));
      }
      return true;
    }
    if (["DELETE", "PATCH"].includes(request.method ?? "") && !download) {
      const update = request.method === "PATCH" ? await bodyOf(request) : undefined;
      if (update && (typeof update.title !== "string" || !update.title.trim() || update.title.length > 100)) {
        throw new RequestError(400, "Enter a chat name under 100 characters.");
      }
      if (typeof update?.title === "string") {
        if (update.source !== undefined && update.source !== "default" && update.source !== "user") {
          throw new RequestError(400, "Invalid title source.", "invalid_parameter", { parameter: "source" });
        }
        const source = update.source ?? "user";
        // Renaming only rewrites the header through the session's serialized,
        // locked writer, so it is safe while a run appends to the transcript.
        if (ctx.deleting) throw new RequestError(409, "Wait for the current operation to finish.", "busy");
        await renameSession(await sessionById(id), update.title.trim(), { source });
        json(response, { id, title: redactSecretsInString(update.title.trim()), titleSource: source });
        return true;
      }
      sessionGuard(id);
      ctx.deleting = true;
      try {
        await sessionById(id);
        const release = await claimSession(id, randomUUID());
        try {
          // Sidechat responses stop and their record is removed with the transcript.
          const reopen = await sidechats.closeSessions([id]);
          try { await deleteSession({ id, penguinHome }); }
          finally { reopen(); }
        } finally {
          await release();
        }
        secretVault.clear(id);
      } finally {
        ctx.deleting = false;
      }
      json(response, { id });
      return true;
    }
  }
  return false;
}
