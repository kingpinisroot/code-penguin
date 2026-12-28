// PENGUIN: Project routes: the projects of the window, their sources, conversations and memory notes. Every other route that
// takes sources or attachments checks them with normalizeSources.
import { createHash, randomUUID } from "node:crypto";
import { lstat, readFile, realpath, stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { realPath } from "../sandbox/path-bytes.js";
import { listSessions } from "../sessions/index.js";
import type { SourceReference } from "../sources.js";
import { slug } from "./extensions-api.js";
import { bodyOf, json } from "./http-core.js";
import { checkPastedImagePath, PastedImageError } from "./pasted-images.js";
import { handlePreferencesRoute } from "./projects-api-settings.js";
import type { DesktopProject, ProjectRouteContext } from "./projects-api-types.js";
import { RequestError, record } from "./request.js";
import type { DesktopPreferences } from "./server-types.js";

/** Paths handleProjectRoute may answer. Like the project ID pattern behind it, this ignores case. */
export const PROJECT_ROUTES = /^\/api\/(?:projects(?:\/|$)|sources\/project$|preferences$)/i;

export const noteRevision = (content: string) => createHash("sha256").update(content).digest("hex");

export async function normalizeSources(value: unknown, limit = 64, pathLimit = 4096, deduplicate = false): Promise<SourceReference[]> {
  if (!Array.isArray(value) || value.length > limit) throw new RequestError(400, `Choose up to ${limit} sources.`);
  const sources: SourceReference[] = [];
  const paths = new Set<string>();
  for (const raw of value) {
    const item = record(raw);
    if (typeof item.path !== "string" || !path.isAbsolute(item.path) || item.path.length > pathLimit) {
      throw new RequestError(400, "Each source needs an absolute file or folder path.");
    }
    let resolved: string;
    // Resolved with its exact bytes: Node would take a folder with a similar name for one that is not valid UTF-8.
    try { resolved = item.path.isWellFormed() ? await realPath(item.path) : item.path; }
    catch { throw new RequestError(400, "A selected source no longer exists."); }
    if (!resolved.isWellFormed()) throw new RequestError(400, "Source paths must be valid UTF-8.");
    const info = await stat(resolved);
    const kind = info.isDirectory() ? "folder" : info.isFile() ? "file" : undefined;
    if (!kind || (item.kind !== undefined && item.kind !== kind)) throw new RequestError(400, "Sources must be regular files or folders.");
    // Pasted images (src/desktop/pasted-images.ts) must be stored image files of the allowed size and type.
    try { await checkPastedImagePath(resolved); }
    catch (error) {
      throw new RequestError(400, error instanceof PastedImageError ? error.message : "This pasted image is no longer available.", "invalid_pasted_image");
    }
    if (paths.has(resolved)) {
      if (deduplicate) continue;
      throw new RequestError(400, "A source was selected more than once.");
    }
    paths.add(resolved);
    const name = (typeof item.name === "string" ? item.name : path.basename(resolved))
      .replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 100);
    const id = item.id === undefined ? randomUUID() : item.id;
    if (typeof id !== "string" || !/^[a-z0-9][a-z0-9-]{0,62}$/i.test(id)) throw new RequestError(400, "Invalid source ID.");
    if (sources.some((source) => source.id === id)) throw new RequestError(400, "Source IDs must be unique.");
    sources.push({ id, name: name || path.basename(resolved), path: resolved, kind });
  }
  return sources;
}

export function legacyProjectId(workspace: string): string {
  return `workspace-${createHash("sha256").update(workspace).digest("hex").slice(0, 20)}`;
}

export function projectList(prefs: DesktopPreferences, workspace: string): DesktopProject[] {
  const projects = (prefs.projects ?? []).map((item) => {
    const root = item.workspace ?? item.path ?? null;
    return {
      id: item.id ?? (root ? legacyProjectId(root) : `project-${createHash("sha256").update(item.name).digest("hex").slice(0, 20)}`),
      name: item.name,
      workspace: root,
      sources: item.sources ?? [],
    };
  });
  if (!Array.isArray(prefs.projects)) {
    projects.push({ id: legacyProjectId(workspace), workspace, name: path.basename(workspace) || workspace, sources: [] });
  }
  return projects;
}

export async function handleMemoryRoute(request: IncomingMessage, response: ServerResponse, url: URL,
  ctx: ProjectRouteContext): Promise<boolean> {
  const { settings, selectedProjectId, operationGuard, requireProject, memoryForProject } = ctx;
  const { pathname, searchParams } = url;
  if (pathname === "/api/memory" && request.method === "GET") {
    const project = requireProject(searchParams.get("projectId") ?? selectedProjectId ?? "");
    const brain = memoryForProject(project);
    const name = searchParams.get("name");
    if (name === null) {
      json(response, { projectId: project.id, directory: brain.manager.getBrainPath(), files: await brain.manager.listBrainFiles(brain.workspace) });
    } else {
      const content = await brain.manager.readBrainFile(brain.workspace, name);
      json(response, { content, revision: noteRevision(content) });
    }
    return true;
  }
  if (pathname === "/api/memory" && request.method === "PUT") {
    if (!settings.preferences) throw new RequestError(409, "Open Code Penguin desktop to save project notes.");
    const { name, content, revision, projectId = selectedProjectId } = await bodyOf(request);
    if (typeof name !== "string" || typeof content !== "string" ||
        (revision !== null && (typeof revision !== "string" || !/^[a-f0-9]{64}$/.test(revision))) || typeof projectId !== "string") {
      throw new RequestError(400, "Provide a filename, Markdown content and note revision.");
    }
    const brain = memoryForProject(requireProject(projectId));
    operationGuard();
    ctx.deleting = true;
    try {
      const exists = (await brain.manager.listBrainFiles(brain.workspace)).includes(name);
      if (revision === null && exists) throw new RequestError(409, "A note with that filename already exists.");
      if (revision !== null && (!exists || noteRevision(await brain.manager.readBrainFile(brain.workspace, name)) !== revision)) {
        throw new RequestError(409, "This note changed on disk. Copy your edits, then reopen the note to see the latest version.");
      }
      await brain.manager.writeBrainFile(brain.workspace, content, name);
    } finally { ctx.deleting = false; }
    json(response, { saved: true });
    return true;
  }

  if (pathname === "/api/memory/import" && request.method === "POST") {
    if (!settings.preferences) throw new RequestError(409, "Open Code Penguin desktop to import project notes.");
    const input = await bodyOf(request);
    const project = requireProject(typeof input.projectId === "string" ? input.projectId : selectedProjectId ?? "");
    if (typeof input.path !== "string" || !path.isAbsolute(input.path) || !/\.md$/i.test(input.path)) {
      throw new RequestError(400, "Choose an absolute Markdown file path ending in .md.");
    }
    const sourceInfo = await lstat(input.path).catch(() => undefined);
    if (!sourceInfo?.isFile() || sourceInfo.isSymbolicLink() || sourceInfo.size > 128 * 1024) {
      throw new RequestError(400, "Imported notes must be regular Markdown files no larger than 128 KiB.");
    }
    const source = await realpath(input.path);
    const name = `${slug(path.basename(source, path.extname(source)), "note")}.md`;
    const brain = memoryForProject(project);
    operationGuard();
    ctx.deleting = true;
    try {
      if ((await brain.manager.listBrainFiles(brain.workspace)).includes(name)) {
        throw new RequestError(409, `A memory note named ${name} already exists.`);
      }
      const content = await readFile(source, "utf8");
      await brain.manager.writeBrainFile(brain.workspace, content, name);
    } finally { ctx.deleting = false; }
    json(response, { projectId: project.id, name, directory: brain.manager.getBrainPath() }, 201);
    return true;
  }
  return false;
}

export async function handleProjectRoute(request: IncomingMessage, response: ServerResponse, url: URL,
  ctx: ProjectRouteContext): Promise<boolean> {
  const { settings, workspace, penguinHome, projects, selectedProjectId, memoryDrafts, operationGuard, projectGuard, nextRun,
    requireProject } = ctx;
  const { pathname } = url;
  if (request.method === "GET" && pathname === "/api/projects") {
    json(response, projects.map((item) => ({
      ...item, path: item.workspace ?? "", sourceCount: item.sources.length, active: item.id === selectedProjectId,
    })));
    return true;
  }
  if (pathname === "/api/projects" && request.method === "POST") {
    if (!settings.preferences) throw new RequestError(409, "Open the installed desktop application to manage projects.");
    const input = await bodyOf(request);
    if (typeof input.name !== "string" || !input.name.trim() || input.name.trim().length > 80) {
      throw new RequestError(400, "Enter a project name under 80 characters.");
    }
    let projectWorkspace: string | null = null;
    if (input.workspace !== undefined && input.workspace !== null && input.workspace !== "") {
      if (typeof input.workspace !== "string" || !path.isAbsolute(input.workspace)) throw new RequestError(400, "Project workspace must be an absolute directory path.");
      try { projectWorkspace = await realpath(input.workspace); }
      catch { throw new RequestError(400, "Project workspace does not exist."); }
      if (!(await stat(projectWorkspace)).isDirectory()) throw new RequestError(400, "Project workspace must be a directory.");
    }
    const sources = input.sources === undefined ? [] : await normalizeSources(input.sources);
    const project: DesktopProject = { id: randomUUID(), name: input.name.trim(), workspace: projectWorkspace, sources };
    // Runs keep the project they started with, so a new project may open during them.
    if (ctx.deleting) throw new RequestError(409, "Wait for the current operation to finish.", "busy");
    ctx.deleting = true;
    try { await settings.preferences.save({ kind: "projectCreate", project }, workspace); }
    finally { ctx.deleting = false; }
    json(response, { ...project, sourceCount: sources.length, active: true }, 201);
    return true;
  }
  if (pathname === "/api/projects/active" && request.method === "PUT") {
    if (!settings.preferences) throw new RequestError(409, "Open the installed desktop application to switch projects.");
    const { id } = await bodyOf(request);
    if (typeof id !== "string") throw new RequestError(400, "Choose a project ID.");
    const project = requireProject(id);
    // Switching projects never stops a run: each run keeps its own project.
    // Runs of another project lose the workbench browser (see the contract).
    if (ctx.deleting) throw new RequestError(409, "Wait for the current operation to finish.", "busy");
    ctx.deleting = true;
    try { await settings.preferences.save({ kind: "projectActivate", id }, workspace); }
    finally { ctx.deleting = false; }
    json(response, { projectId: project.id });
    return true;
  }
  const projectRoute = pathname.match(/^\/api\/projects\/([a-z0-9][a-z0-9-]{0,62})(?:\/(sources|sessions))?$/i);
  if (projectRoute) {
    const [, id, section] = projectRoute;
    const project = requireProject(id);
    if (request.method === "GET" && !section) {
      json(response, { ...project, path: project.workspace ?? "", sourceCount: project.sources.length, active: project.id === selectedProjectId });
      return true;
    }
    if (request.method === "PATCH" && !section) {
      if (!settings.preferences) throw new RequestError(409, "Open the installed desktop application to manage projects.");
      const input = await bodyOf(request);
      if (typeof input.name !== "string" || !input.name.trim() || input.name.trim().length > 80) throw new RequestError(400, "Enter a project name under 80 characters.");
      let projectWorkspace = project.workspace;
      if (Object.hasOwn(input, "workspace")) {
        if (input.workspace === null || input.workspace === "") projectWorkspace = null;
        else {
          if (typeof input.workspace !== "string" || !path.isAbsolute(input.workspace)) throw new RequestError(400, "Project workspace must be an absolute directory path.");
          try { projectWorkspace = await realpath(input.workspace); } catch { throw new RequestError(400, "Project workspace does not exist."); }
          if (!(await stat(projectWorkspace)).isDirectory()) throw new RequestError(400, "Project workspace must be a directory.");
        }
      }
      const updated = { ...project, name: input.name.trim(), workspace: projectWorkspace };
      operationGuard();
      // Renaming is always safe; moving the folder would strand the project's running chats.
      if (projectWorkspace !== project.workspace) projectGuard(id, "Stop this project's active runs before changing its folder.");
      ctx.deleting = true;
      try { await settings.preferences.save({ kind: "projectUpdate", project: updated }, workspace); }
      finally { ctx.deleting = false; }
      json(response, { ...updated, sourceCount: updated.sources.length, active: updated.id === selectedProjectId });
      return true;
    }
    if (request.method === "DELETE" && !section) {
      if (!settings.preferences) throw new RequestError(409, "Open the installed desktop application to manage projects.");
      operationGuard();
      projectGuard(id, "Stop this project's active runs before removing it.");
      ctx.deleting = true;
      try { await settings.preferences.save({ kind: "projectDelete", id }, workspace); }
      finally { ctx.deleting = false; }
      // The project's memory drafts go with it; its memory notes stay in its folder.
      await memoryDrafts.removeProject(id).catch(() => undefined);
      json(response, { id, deleted: true, sourcesDeleted: false, conversationsDeleted: false });
      return true;
    }
    if (section === "sources" && request.method === "GET") {
      json(response, { projectId: id, sources: project.sources });
      return true;
    }
    if (section === "sources" && request.method === "PUT") {
      if (!settings.preferences) throw new RequestError(409, "Open the installed desktop application to save project sources.");
      const sources = await normalizeSources((await bodyOf(request)).sources);
      operationGuard();
      ctx.deleting = true;
      try { await settings.preferences.save({ kind: "projectSources", id, sources }, workspace); }
      finally { ctx.deleting = false; }
      json(response, { projectId: id, sources, ...nextRun() });
      return true;
    }
    if (section === "sessions" && request.method === "GET") {
      json(response, await listSessions({ penguinHome, projectId: id, projects }));
      return true;
    }
  }
  if (pathname === "/api/sources/project" && request.method === "GET") {
    json(response, { sources: projects.find((item) => item.workspace === workspace)?.sources ?? [] });
    return true;
  }
  if (pathname === "/api/sources/project" && request.method === "PUT") {
    if (!settings.preferences) throw new RequestError(409, "Open the installed desktop application to save project sources.");
    const update = await bodyOf(request);
    const sources = await normalizeSources(update.sources);
    const currentProject = projects.find((item) => item.workspace === workspace) ?? requireProject(selectedProjectId ?? "");
    operationGuard();
    ctx.deleting = true;
    try { await settings.preferences.save({ kind: "projectSources", id: currentProject.id, sources }, workspace); }
    finally { ctx.deleting = false; }
    json(response, { sources, ...nextRun() });
    return true;
  }
  return handlePreferencesRoute(request, response, url, ctx);
}
