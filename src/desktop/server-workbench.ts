// PENGUIN: The workbench of a window: the folder a request or chat works in and its deny list, the file list behind mentions and
// search, the order of Git writes, the event streams that follow a workspace, the managed preview, and reveal/open for Electron.
// See WORKBENCH_CONTRACT.md.
import { existsSync } from "node:fs";
import { realpath } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { PenguinConfig } from "../config/index.js";
import { createRuntimeSandbox } from "../sandbox/manager.js";
import type { Session } from "../sessions/index.js";
// From the index, not ./listFiles.js: tools register themselves when they load, and the index fixes their order.
import { listFiles } from "../tools/index.js";
import type { Artifact } from "./artifacts.js";
import { STREAM_BUFFER_LIMIT } from "./http-core.js";
import type { MemoryDraft } from "./memory-drafts.js";
import { WorkspacePreview } from "./preview-server.js";
import { RequestError, record } from "./request.js";
import type { DesktopPreferences } from "./server-types.js";
import type { DesktopWindow } from "./server-window.js";
import { WATCH_LIMITS, WatcherRegistry, WorkspaceWatcher } from "./workbench-watch.js";
import { assertSafeToOpen, gitDirectoryFor, resolveWorkspaceEntry, WorkbenchError } from "./workbench.js";
import { activeWorktreePath } from "./worktrees.js";

/** `sessionId`: the stream follows that chat's worktree. */
interface EventStream { projectId: string; workspace: string; sessionId?: string; activeProjectId?: string; send(event: object): void; end(reason?: string): void }

/** What a project's event streams learn about a conversation artifact. */
export const artifactEvent = (sessionId: string, action: "created" | "updated" | "removed", artifact: Partial<Artifact> & { id: string }) => ({
  type: "artifact_changed", action, sessionId, artifactId: artifact.id,
  ...(action === "removed" ? {} : { revision: artifact.revision, title: artifact.title, updatedBy: artifact.updatedBy }),
});
/** What a project's event streams learn about a memory draft. */
export const draftEvent = (action: "proposed" | "accepted" | "dismissed", draft: MemoryDraft) => ({
  type: "memory_draft_changed", action, draftId: draft.id, status: draft.status, title: draft.title,
});

export type DesktopWorkbench = ReturnType<typeof createWorkbench>;

export function createWorkbench(desktop: DesktopWindow) {
  const { workspace, penguinHome, sessionById, prefsAt, chatConfig, projectState } = desktop;
  /**
   * The latest Git write per workspace: writes to one repository run one after another.
   */
  const gitWrites = new Map<string, Promise<void>>();
  /** Run one Git write after the previous one of the same repository folder. */
  const serialGitWrite = async <T>(folder: string, write: () => Promise<T>): Promise<T> => {
    const key = await realpath(folder).catch(() => folder);
    const previous = gitWrites.get(key) ?? Promise.resolve();
    const work = previous.catch(() => undefined).then(write);
    const settled = work.then(() => undefined, () => undefined);
    gitWrites.set(key, settled);
    void settled.then(() => { if (gitWrites.get(key) === settled) gitWrites.delete(key); });
    return work;
  };
  /**
   * Workbench scope for a project: its run workspace (the launch workspace
   * when it has none) and the sandbox deny list. Shared by the HTTP routes,
   * the event stream and the Electron file actions.
   */
  const workbenchContext = async (projectParam: string | null, requireActive = false, sessionParam?: unknown) => {
    const { prefs, projects, selectedProjectId } = projectState();
    const projectId = projectParam ?? selectedProjectId ?? "";
    if (requireActive && projectId !== selectedProjectId) {
      throw new WorkbenchError(409, "not_active_project", "Switch to this project before using its files.");
    }
    const project = projects.find((item) => item.id === projectId);
    if (!project) throw new RequestError(404, "Project not found.");
    // A chat with its own worktree sees that folder; every other request the project folder.
    let chat: Session | undefined;
    if (sessionParam !== undefined && sessionParam !== null && sessionParam !== "") {
      if (typeof sessionParam !== "string") throw new RequestError(400, "Invalid session ID.");
      chat = await sessionById(sessionParam);
      if (chat.projectId && chat.projectId !== projectId) throw new RequestError(409, "This chat belongs to another project.");
    }
    const worktree = activeWorktreePath(chat, projectId);
    const runWorkspace = worktree ?? (project.workspace || workspace);
    const config = await chatConfig(runWorkspace, prefsAt(runWorkspace) ?? prefs);
    const sandbox = createRuntimeSandbox(config.sandbox, runWorkspace, penguinHome, false);
    return { projectId, selectedProjectId, scope: { workspace: runWorkspace, isDenied: (file: string) => sandbox.isPathDenied(file) },
      denyKey: JSON.stringify(config.sandbox?.denyPaths ?? []), sessionId: chat?.id, worktree: Boolean(worktree) };
  };

  const mentionFiles = new Map<string, { expires: number; paths: Promise<string[]>; ready?: string[] }>();
  /**
   * Workspace-relative file paths of a run workspace (up to 8,000), without
   * folders and sandbox-denied paths. Cached briefly; shared by file mentions
   * and the unified search.
   */
  const projectFilePaths = async (runWorkspace: string, runPrefs: DesktopPreferences, loadedConfig?: PenguinConfig) => {
    const config = loadedConfig ?? await chatConfig(runWorkspace, runPrefs);
    const key = JSON.stringify([runWorkspace, config.sandbox?.denyPaths]);
    let entry = mentionFiles.get(key);
    if (!entry || entry.expires <= Date.now()) {
      if (!entry && mentionFiles.size >= 8) mentionFiles.delete(mentionFiles.keys().next().value!);
      const sandbox = createRuntimeSandbox(config.sandbox, runWorkspace, penguinHome, false);
      // Callers keep the previous listing while one refresh walks the workspace.
      const previous = entry?.ready;
      const next: { expires: number; paths: Promise<string[]>; ready?: string[] } = {
        expires: Date.now() + 15_000, ...(previous ? { ready: previous } : {}),
        paths: listFiles({ maxEntries: 8000 }, {
          workspace: runWorkspace, isPathDenied: (file) => sandbox.isToolPathDenied(file),
        }).then(({ entries }) => entries.filter((file) => !file.endsWith("/") && !/[\x00-\x1f\x7f]/.test(file))),
      };
      next.paths.then((paths) => { next.ready = paths; }, () => {
        // A failed listing is not cached: the next caller retries (keeping any previous listing meanwhile).
        if (mentionFiles.get(key) !== next) return;
        if (next.ready) next.expires = 0;
        else mentionFiles.delete(key);
      });
      mentionFiles.set(key, next);
      entry = next;
    }
    return entry.ready ?? entry.paths;
  };

  const watchers = new WatcherRegistry();
  const streams = new Set<EventStream>();
  // Managed read-only preview of the active project's files for the workbench
  // browser. Stopped when its project stops being active and on shutdown.
  const preview = new WorkspacePreview();
  /** Send an event to every workbench event stream of a project. */
  const broadcast = (projectId: string | undefined, event: object) => {
    if (!projectId) return;
    for (const stream of streams) if (stream.projectId === projectId) stream.send(event);
  };
  let previewOwner: { projectId: string; workspace: string; worktree: boolean } | undefined;
  const previewScope = async (projectId: string, sessionId?: unknown) => {
    const { scope, selectedProjectId: activeProjectId, worktree } = await workbenchContext(projectId, true, sessionId);
    if (previewOwner && (previewOwner.projectId !== projectId || previewOwner.workspace !== scope.workspace)) await preview.stop();
    previewOwner = { projectId: activeProjectId ?? projectId, workspace: scope.workspace, worktree };
    return scope;
  };
  const stopPreview = async () => {
    previewOwner = undefined;
    await preview.stop();
  };
  const revalidatePreview = () => {
    if (!previewOwner) return;
    const { projects, selectedProjectId } = projectState();
    const project = projects.find((item) => item.id === previewOwner!.projectId);
    // A worktree preview stays while its folder exists; a project preview while the project keeps its folder.
    const folderChanged = previewOwner.worktree ? !existsSync(previewOwner.workspace) : (project?.workspace || workspace) !== previewOwner.workspace;
    if (!project || selectedProjectId !== previewOwner.projectId || folderChanged) {
      void stopPreview();
    }
  };
  /** After a settings change, close streams whose project or workspace changed and announce activation changes. */
  const revalidateStreams = () => {
    revalidatePreview();
    if (!streams.size) return;
    const { projects, selectedProjectId } = projectState();
    for (const stream of streams) {
      const project = projects.find((item) => item.id === stream.projectId);
      if (!project) stream.end("project_removed");
      else if (stream.sessionId ? !existsSync(stream.workspace) : (project.workspace || workspace) !== stream.workspace) stream.end("workspace_changed");
      else if (selectedProjectId !== stream.activeProjectId) {
        stream.activeProjectId = selectedProjectId;
        stream.send({ type: "active_project_changed", activeProjectId: selectedProjectId ?? null });
      }
    }
  };
  /** A chat left its worktree: its streams and preview follow the project folder from their next request. */
  const chatFolderChanged = (sessionId: string, folder: string) => {
    for (const stream of streams) if (stream.sessionId === sessionId) stream.end("workspace_changed");
    if (previewOwner?.workspace === folder) void stopPreview();
  };
  /** Validate a reveal/open request for the Electron main process; returns the real path. */
  const resolveFileAction = async (action: "reveal" | "open", request: unknown) => {
    const input = record(request);
    if (typeof input.projectId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(input.projectId)) {
      throw new RequestError(400, "Invalid project ID.", "invalid_parameter", { parameter: "projectId" });
    }
    const { scope } = await workbenchContext(input.projectId, true, input.session);
    const entry = await resolveWorkspaceEntry(scope, input.path);
    if (action === "open") assertSafeToOpen(entry);
    return entry;
  };

  let openingStreams = 0;
  const openEventStream = async (request: IncomingMessage, response: ServerResponse, projectParam: string | null, sessionParam: string | null) => {
    // Count streams still being set up, so concurrent requests cannot pass the cap together.
    if (streams.size + openingStreams >= WATCH_LIMITS.maxStreams) {
      throw new WorkbenchError(429, "too_many_streams", "Too many workbench event streams are open.", { limit: WATCH_LIMITS.maxStreams });
    }
    openingStreams++;
    try { await startEventStream(request, response, projectParam, sessionParam); }
    finally { openingStreams--; }
  };
  const startEventStream = async (request: IncomingMessage, response: ServerResponse, projectParam: string | null, sessionParam: string | null) => {
    const { projectId, selectedProjectId, scope, denyKey, sessionId: chatId, worktree } = await workbenchContext(projectParam, false, sessionParam);
    const sessionId = worktree ? chatId : undefined;
    const root = await realpath(scope.workspace).catch(() => {
      throw new WorkbenchError(404, "not_found", "The workspace folder no longer exists.");
    });
    const lease = await watchers.acquire(JSON.stringify([root, denyKey]), async () => {
      const watcher = new WorkspaceWatcher(root, scope.isDenied, { gitDirectory: await gitDirectoryFor(root) });
      try { await watcher.start(); }
      catch {
        watcher.close();
        throw new WorkbenchError(503, "watch_unavailable", "The workspace cannot be watched for changes.");
      }
      return watcher;
    });
    response.writeHead(200, { "Content-Type": "application/x-ndjson; charset=utf-8" });
    response.flushHeaders();
    let sequence = 0;
    let finished = false;
    const send = (event: object) => {
      if (finished || response.writableEnded || response.destroyed) return;
      const line = `${JSON.stringify({ ...event, projectId, seq: ++sequence })}\n`;
      // A client that stopped reading is cut off rather than buffered without bound.
      if (response.writableLength + Buffer.byteLength(line) > STREAM_BUFFER_LIMIT) { end(); response.destroy(); return; }
      response.write(line);
    };
    const end = (reason?: string) => {
      if (finished) return;
      if (reason) send({ type: "closed", reason });
      finished = true;
      clearInterval(ping);
      unsubscribe();
      lease.release();
      streams.delete(stream);
      response.end();
    };
    const stream: EventStream = { projectId, workspace: scope.workspace, ...(sessionId ? { sessionId } : {}), activeProjectId: selectedProjectId, send, end };
    streams.add(stream);
    const unsubscribe = lease.watcher.subscribe((event) => {
      if (event.type === "closed") end(event.reason);
      else send(event);
    });
    const ping = setInterval(() => send({ type: "ping" }), WATCH_LIMITS.pingMs);
    ping.unref();
    request.on("close", () => end());
    response.on("close", () => end());
    // The client may have gone while the watcher was starting.
    if (response.destroyed || request.destroyed) { end(); return; }
    const { watcher } = lease;
    send({ type: "ready", watchedDirectories: watcher.watchedDirectories, limited: watcher.limited, degraded: watcher.degraded,
      git: watcher.watchingGit, limits: { ...WATCH_LIMITS } });
  };

  return {
    serialGitWrite, workbenchContext, projectFilePaths, watchers, streams, broadcast, preview, previewScope, stopPreview,
    revalidateStreams, chatFolderChanged, resolveFileAction, openEventStream,
  };
}
