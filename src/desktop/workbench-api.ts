// PENGUIN: Workbench routes: terminals, workspace files, Git, file and chat mentions, attachments.
//
//   GET    /api/terminals                          the project's open terminals
//   POST   /api/terminals                          open one in the chat's run folder
//   GET    /api/terminals/:id/stream               output (NDJSON)
//   POST   /api/terminals/:id/(input|resize)
//   DELETE /api/terminals/:id
//   GET    /api/workbench/events                   workspace and project events (NDJSON)
//   GET    /api/workspace/(tree|file|preview)      read the run workspace
//   PUT    /api/workspace/file                     save the user's own edit
//   GET    /api/git/(status|diff|changes|log|blame)
//   POST   /api/git/(stage|unstage|stage-hunks|commit|push|pull-request)
//   GET    /api/mentions                           files matching `q`
//   POST   /api/mentions                           reference a file, a folder or another conversation
//   POST   /api/attachments                        check files and folders to attach
//   POST   /api/attachments/pasted-image           store a pasted image; /discard removes it
//   POST   /api/attachments/preview                bytes of an attached image
import { realpath } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import type { PenguinConfig } from "../config/index.js";
import { readAttachedImage } from "../llm/images.js";
import { createRuntimeSandbox } from "../sandbox/manager.js";
import { messagesFromEvents, redactStreamingReasoning, type Session, type SessionMessage } from "../sessions/index.js";
import type { SourceReference } from "../sources.js";
import { PathSafetyError, resolveAllowedToolPath } from "../tools/fsutil.js";
import { gitCommit, gitPullRequest, gitPush, gitStage, gitStageHunks, gitUnstage, type GitWriteScope } from "./git-write.js";
import { bodyOf, json, STREAM_BUFFER_LIMIT } from "./http-core.js";
import { decodeImageDataUrl, discardPastedImage, PASTED_IMAGE_LIMITS, PastedImageError, savePastedImage, takePastedImageRequest } from "./pasted-images.js";
import { resolvePermissionPreset } from "./permissions.js";
import { RequestError } from "./request.js";
import { activePermissionPreset, permissionFallback } from "./runtime-plan.js";
import type { DesktopPreferences } from "./server.js";
import type { TerminalManager } from "./terminals.js";
import { gitBlame, gitChangeset, gitDiff, gitLog, gitStatus, parseStagedFlag, parseTreeDepth, saveWorkspaceFile, workspaceFile,
  workspacePreview, workspaceTree, type WorkbenchScope } from "./workbench.js";

export interface WorkbenchRouteContext {
  penguinHome: string;
  terminals: TerminalManager;
  /** Run one Git write after the previous one of the same repository folder. */
  serialGitWrite<T>(folder: string, write: () => Promise<T>): Promise<T>;
  sessionById(id: string): Promise<Session>;
  /** Project, run folder and offered preferences of a request, checked against the session's project. */
  chatContext(requestedProject: unknown, session?: Session): {
    project: { workspace: string | null }; projectId: string; runWorkspace: string; runPrefs: DesktopPreferences;
  };
  chatConfig(runWorkspace: string, runPrefs: DesktopPreferences): Promise<PenguinConfig>;
  /** A project's run workspace (or its chat's worktree) with the sandbox deny list. */
  workbenchContext(projectParam: string | null, requireActive?: boolean, sessionParam?: unknown): Promise<{
    projectId: string; scope: WorkbenchScope; sessionId?: string;
  }>;
  trustFor(workspace: string): Promise<boolean>;
  /** Cached workspace-relative file paths, without sandbox-denied ones. */
  projectFilePaths(runWorkspace: string, runPrefs: DesktopPreferences): Promise<string[]>;
  normalizeSources(value: unknown, limit?: number, pathLimit?: number, deduplicate?: boolean): Promise<SourceReference[]>;
  openEventStream(request: IncomingMessage, response: ServerResponse, projectParam: string | null, sessionParam: string | null): Promise<void>;
}

/** Paths this module may answer. The server checks it first, so other routes do not wait for this handler. */
export const WORKBENCH_ROUTES = /^\/api\/(?:terminals|workbench|workspace|git|mentions|attachments)(?:\/|$)/;

export async function handleWorkbenchRoute(request: IncomingMessage, response: ServerResponse, url: URL,
  ctx: WorkbenchRouteContext): Promise<boolean> {
  const { penguinHome, terminals, serialGitWrite, sessionById, chatContext, chatConfig, workbenchContext, trustFor, projectFilePaths,
    normalizeSources, openEventStream } = ctx;
  const { pathname, searchParams } = url;
  if (pathname === "/api/terminals" && request.method === "GET") {
    const { projectId } = await workbenchContext(searchParams.get("projectId"), false);
    json(response, { terminals: terminals.list(projectId) });
    return true;
  }
  if (pathname === "/api/terminals" && request.method === "POST") {
    // The user's own shell in the chat's run folder (its worktree or the project folder); not sandboxed.
    const input = await bodyOf(request);
    const { projectId, scope, sessionId } = await workbenchContext(typeof input.projectId === "string" ? input.projectId : null, false, input.session);
    const cwd = await realpath(scope.workspace).catch(() => scope.workspace);
    json(response, { terminal: await terminals.create({ projectId, sessionId: sessionId ?? null, cwd, cols: input.cols, rows: input.rows }) }, 201);
    return true;
  }
  const terminalRoute = pathname.match(/^\/api\/terminals\/([0-9a-f-]{36})(?:\/(stream|input|resize))?$/);
  if (terminalRoute) {
    const [, id, action] = terminalRoute;
    if (action === "stream" && request.method === "GET") {
      terminals.info(id!); // A closed terminal is a 404, not an empty stream.
      response.writeHead(200, { "Content-Type": "application/x-ndjson; charset=utf-8" });
      response.flushHeaders();
      let detach = () => undefined as void;
      const finish = () => { detach(); if (!response.writableEnded) response.end(); };
      const send = (event: object) => {
        if (response.writableEnded || response.destroyed) return;
        const line = `${JSON.stringify(event)}\n`;
        // A renderer that stopped reading is cut off; it re-attaches and gets the replay.
        if (response.writableLength + Buffer.byteLength(line) > STREAM_BUFFER_LIMIT) { finish(); response.destroy(); return; }
        response.write(line);
      };
      try {
        detach = terminals.attach(id!, (event) => {
          send(event);
          if (event.type !== "replay" && event.type !== "output") queueMicrotask(finish);
        });
      } catch (error) {
        send({ type: "error", code: error instanceof RequestError ? error.code : "terminal_failed" });
        finish();
        return true;
      }
      response.once("close", () => detach());
      return true;
    }
    if (action === "input" && request.method === "POST") {
      terminals.input(id!, (await bodyOf(request, 128)).data);
      json(response, { ok: true });
      return true;
    }
    if (action === "resize" && request.method === "POST") {
      const input = await bodyOf(request);
      terminals.resize(id!, input.cols, input.rows);
      json(response, { ok: true });
      return true;
    }
    if (!action && request.method === "DELETE") {
      terminals.close(id!);
      json(response, { closed: true });
      return true;
    }
  }
  if (request.method === "GET" && pathname === "/api/workbench/events") {
    await openEventStream(request, response, searchParams.get("projectId"), searchParams.get("session"));
    return true;
  }
  if (request.method === "GET" && pathname === "/api/workspace/preview") {
    const { projectId, scope } = await workbenchContext(searchParams.get("projectId"), false, searchParams.get("session"));
    const preview = await workspacePreview(scope, searchParams.get("path"));
    // Untrusted bytes: never sniffed, never framed, inert if navigated to.
    response.writeHead(200, {
      "Content-Type": preview.contentType, "Content-Length": preview.bytes.length,
      "Content-Security-Policy": "default-src 'none'; sandbox", "Content-Disposition": "attachment",
      "Cross-Origin-Resource-Policy": "same-origin", "X-Frame-Options": "DENY",
      "X-Penguin-Project-Id": encodeURIComponent(projectId), "X-Penguin-Preview-Kind": preview.kind,
      "X-Penguin-Modified-At": preview.modifiedAt,
    });
    response.end(preview.bytes);
    return true;
  }
  const workbenchRoutes: Record<string, (scope: WorkbenchScope) => Promise<object>> = {
    "/api/workspace/tree": (scope) => workspaceTree(scope, searchParams.get("path"), parseTreeDepth(searchParams.get("depth"))),
    "/api/workspace/file": (scope) => workspaceFile(scope, searchParams.get("path")),
    "/api/git/status": (scope) => gitStatus(scope),
    "/api/git/diff": (scope) => gitDiff(scope, searchParams.get("path"), parseStagedFlag(searchParams.get("staged"))),
    "/api/git/changes": (scope) => gitChangeset(scope, { cursor: searchParams.get("cursor"), limit: searchParams.get("limit"),
      fingerprint: searchParams.get("fingerprint") }),
    "/api/git/log": (scope) => gitLog(scope, { path: searchParams.get("path"), revision: searchParams.get("revision"),
      cursor: searchParams.get("cursor"), limit: searchParams.get("limit") }),
    "/api/git/blame": (scope) => gitBlame(scope, { path: searchParams.get("path"), revision: searchParams.get("revision"),
      startLine: searchParams.get("startLine"), lineCount: searchParams.get("lineCount") }),
  };
  if (request.method === "PUT" && pathname === "/api/workspace/file") {
    // The user's own edit from the editor: the same scope and checks as reading the file.
    // JSON can escape one byte as six, so 1 MiB of text needs a larger body; the file limit applies to the content.
    const input = await bodyOf(request, 6 * 1024 + 64);
    const { projectId, scope } = await workbenchContext(typeof input.projectId === "string" ? input.projectId : null, false, input.session);
    json(response, { projectId, ...await saveWorkspaceFile(scope, input) });
    return true;
  }
  if (request.method === "GET" && Object.hasOwn(workbenchRoutes, pathname)) {
    // Read-only workbench: the run workspace of the active (or requested)
    // project, filtered by the same sandbox deny list as file mentions.
    const { projectId, scope } = await workbenchContext(searchParams.get("projectId"), false, searchParams.get("session"));
    json(response, { projectId, ...await workbenchRoutes[pathname](scope) });
    return true;
  }
  const gitWriteRoutes: Record<string, (scope: GitWriteScope, input: Record<string, unknown>, signal: AbortSignal) => Promise<object>> = {
    "/api/git/stage": gitStage,
    "/api/git/unstage": gitUnstage,
    "/api/git/stage-hunks": gitStageHunks,
    "/api/git/commit": gitCommit,
    "/api/git/push": gitPush,
    "/api/git/pull-request": gitPullRequest,
  };
  if (request.method === "POST" && Object.hasOwn(gitWriteRoutes, pathname)) {
    // The user's own Git actions: trusted projects only, one write per repository at a time.
    const input = await bodyOf(request);
    const projectParam = typeof input.projectId === "string" ? input.projectId : null;
    const { projectId, scope } = await workbenchContext(projectParam, false, input.session);
    const trusted = await trustFor(scope.workspace);
    const closed = new AbortController();
    const onClose = () => { if (!response.writableEnded) closed.abort(); };
    response.once("close", onClose);
    try {
      json(response, { projectId, ...await serialGitWrite(scope.workspace,
        () => gitWriteRoutes[pathname]({ ...scope, trusted }, input, closed.signal)) });
    } finally {
      response.off("close", onClose);
    }
    return true;
  }
  if (pathname === "/api/mentions" && request.method === "GET") {
    const sessionId = searchParams.get("session");
    const session = sessionId ? await sessionById(sessionId) : undefined;
    const { project, runWorkspace, runPrefs } = chatContext(searchParams.get("projectId") ?? undefined, session);
    if (!project.workspace) { json(response, { files: [] }); return true; }
    const query = (searchParams.get("q") ?? "").slice(0, 256).toLowerCase();
    const paths = await projectFilePaths(runWorkspace, runPrefs);
    const files = paths.filter((file) => file.toLowerCase().includes(query)).slice(0, 8);
    json(response, { files });
    return true;
  }
  if (pathname === "/api/mentions" && request.method === "POST") {
    const input = await bodyOf(request);
    const current = typeof input.session === "string" ? await sessionById(input.session) : undefined;
    const { project, projectId, runWorkspace, runPrefs } = chatContext(input.projectId, current);
    if ((input.kind === "file" || input.kind === "folder") && typeof input.path === "string" && project.workspace) {
      const config = await chatConfig(runWorkspace, runPrefs);
      const sandbox = createRuntimeSandbox(config.sandbox, runWorkspace, penguinHome, false);
      let selected: string;
      try {
        selected = await resolveAllowedToolPath(runWorkspace, input.path, (file) => sandbox.isToolPathDenied(file));
      } catch (error) {
        if (error instanceof PathSafetyError) {
          if (error.message.startsWith("Sandbox:")) throw new RequestError(403, "This path is protected.", "denied");
          if (error.message.startsWith("Path outside workspace:") || error.message.startsWith("Symlink component rejected:")) {
            throw new RequestError(403, "The path leaves the workspace.", "outside_workspace");
          }
          throw new RequestError(400, "Choose a workspace file.", "invalid_path");
        }
        throw error;
      }
      const [file] = await normalizeSources([{ path: selected, kind: input.kind }], 1, 1024);
      json(response, { file });
      return true;
    }
    if (input.kind === "session" && typeof input.id === "string" && input.id !== current?.id) {
      const source = await sessionById(input.id);
      if (chatContext(undefined, source).projectId !== projectId) throw new RequestError(403, "Choose a conversation from this project.");
      const messages = messagesFromEvents(source.events);
      const snippet = (text: string) => redactStreamingReasoning(text).slice(0, 1100);
      if (input.list === true) {
        const entries: Array<{ index: number; role: string; preview: string; reply?: string }> = [];
        for (let index = 0; index < messages.length; index++) {
          const message = messages[index];
          if (message.role === "user") {
            const reply = messages[index + 1]?.role === "assistant" ? messages[index + 1] : undefined;
            entries.push({ index, role: "user", preview: snippet(message.content),
              ...(reply?.content ? { reply: snippet(reply.content) } : {}) });
          } else if (message.role === "assistant" && messages[index - 1]?.role !== "user") {
            entries.push({ index, role: "assistant", preview: snippet(message.content) });
          }
        }
        const recent = entries.filter(({ preview, reply }) => preview || reply).slice(-50);
        if (!recent.length) throw new RequestError(400, "This conversation has no text to reference.");
        json(response, { messages: recent });
        return true;
      }
      let selected: SessionMessage[];
      if (input.messageIndex === undefined) {
        // Compatibility: the most recent exchange.
        let replyIndex = -1;
        for (let index = messages.length - 1; index >= 0; index--) {
          if (messages[index].role === "assistant") { replyIndex = index; break; }
        }
        let prompt: SessionMessage | undefined;
        for (let index = Math.max(0, replyIndex) - 1; index >= 0; index--) {
          if (messages[index].role === "user") { prompt = messages[index]; break; }
        }
        selected = [prompt, messages[replyIndex]].filter((message): message is SessionMessage => Boolean(message));
      } else {
        const index = Number(input.messageIndex);
        if (!Number.isInteger(index) || index < 0 || index >= messages.length) throw new RequestError(400, "Choose a message from this conversation.");
        selected = [messages[index]];
        if (selected[0].role === "assistant" && messages[index - 1]?.role === "user") selected.unshift(messages[index - 1]);
        if (selected[0].role === "user" && messages[index + 1]?.role === "assistant") selected.push(messages[index + 1]);
      }
      const excerpts = selected.filter(({ content }) => content)
        .map((message) => `${message.role === "user" ? "User" : "Assistant"}: ${snippet(message.content)}`);
      if (!excerpts.length) throw new RequestError(400, "This conversation has no text to reference.");
      json(response, { excerpt: `Conversation excerpt — ${source.title?.slice(0, 100) || "Untitled chat"}\n${excerpts.join("\n")}` });
      return true;
    }
    throw new RequestError(400, "Choose a workspace file or another conversation in this project.");
  }
  if (pathname === "/api/attachments" && request.method === "POST") {
    const input = await bodyOf(request);
    const attachments = await normalizeSources(input.attachments, 32, 1024, true);
    if (attachments.length > 16) throw new RequestError(400, "Attach up to 16 files or folders per message.");
    json(response, { attachments });
    return true;
  }
  // A pasted image (data URL) stored as a new private file; the reply is an
  // attachment for POST /api/run. Electron pastes go through the preload's
  // readClipboardImage() instead, which stores the image the same way.
  if (pathname === "/api/attachments/pasted-image" && request.method === "POST") {
    // Checked before the body is read: each request may carry 14 MiB.
    if (!takePastedImageRequest()) {
      throw new RequestError(429, "Too many pasted images. Try again in a minute.", "pasted_image_rate_limited",
        { limit: PASTED_IMAGE_LIMITS.requestsPerMinute });
    }
    const input = await bodyOf(request, 14 * 1024); // 10 MiB as base64, plus the JSON around it
    let stored;
    try { stored = await savePastedImage(decodeImageDataUrl(input.dataUrl).bytes); }
    catch (error) {
      if (!(error instanceof PastedImageError)) throw error;
      throw new RequestError(error.code === "too_large" ? 413 : error.code === "storage" ? 500 : 400, error.message, `pasted_image_${error.code}`);
    }
    const [attachment] = await normalizeSources([{ path: stored.path, name: stored.name, kind: "file" }], 1, 1024);
    json(response, { attachment, mimeType: stored.mimeType, size: stored.size }, 201);
    return true;
  }
  // Remove a pasted image the user took off the draft before sending it.
  // Only files in the pasted-image directory are ever deleted, and none that a
  // run or conversation has taken (markPastedImagesUsed).
  if (pathname === "/api/attachments/pasted-image/discard" && request.method === "POST") {
    const input = await bodyOf(request);
    json(response, { discarded: await discardPastedImage(input.path) });
    return true;
  }
  if (pathname === "/api/attachments/preview" && request.method === "POST") {
    const input = await bodyOf(request);
    if (input.session !== undefined && typeof input.session !== "string") throw new RequestError(400, "Invalid session.");
    const session = typeof input.session === "string" ? await sessionById(input.session) : undefined;
    const { runWorkspace, runPrefs } = chatContext(input.projectId, session);
    const config = await chatConfig(runWorkspace, runPrefs);
    const resolved = resolvePermissionPreset(activePermissionPreset(runPrefs, config), permissionFallback(runPrefs, config));
    const sandbox = createRuntimeSandbox(config.sandbox, runWorkspace, penguinHome,
      resolved.approval === "plan", resolved.shell);
    if (typeof input.path !== "string" || !path.isAbsolute(input.path) || input.path.length > 1024) {
      throw new RequestError(400, "Choose an attachment to preview.");
    }
    const image = sandbox.isToolPathDenied(input.path) ? undefined : await readAttachedImage({ kind: "file", path: input.path });
    if (!image) { response.writeHead(204).end(); return true; }
    response.writeHead(200, { "Content-Type": image.mimeType });
    response.end(image.bytes);
    return true;
  }
  return false;
}
