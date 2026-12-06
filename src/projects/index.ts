import fs from "node:fs/promises";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { withFileLock } from "../util/fileLock.js";

export interface Project {
  id: string;
  name: string;
  workspace: string | null;
  sources: Array<{ id: string; name: string; path: string; kind: "file" | "folder" }>;
}
export interface ProjectRegistry {
  version: 1;
  activeProjectId?: string;
  desktopProjectsImported?: true;
  projects: Project[];
}
const validId = /^[a-z0-9][a-z0-9-]{0,62}$/i;
const validProjectId = /^[a-z0-9][a-z0-9_-]{0,62}$/i;
const registryPath = (home: string) => path.join(home, "projects.json");

function parseRegistry(input: unknown): ProjectRegistry {
  if (!input || typeof input !== "object") throw new Error("Invalid project registry.");
  const value = input as Record<string, unknown>;
  if (value.version !== 1 || !Array.isArray(value.projects)) throw new Error("Invalid project registry projects.");
  const projects = value.projects.map((raw): Project => {
    if (!raw || typeof raw !== "object") throw new Error("Invalid project entry.");
    const item = raw as Record<string, unknown>;
    if (typeof item.id !== "string" || !validProjectId.test(item.id) || typeof item.name !== "string" ||
        !(item.workspace === null || (typeof item.workspace === "string" && path.isAbsolute(item.workspace)))) {
      throw new Error("Invalid project entry.");
    }
    const rawSources = item.sources ?? [];
    if (!Array.isArray(rawSources) || rawSources.length > 64) throw new Error("Invalid project sources.");
    const sources = rawSources.map((rawSource) => {
      if (!rawSource || typeof rawSource !== "object") throw new Error("Invalid project source.");
      const source = rawSource as Record<string, unknown>;
      if (typeof source.id !== "string" || !validId.test(source.id) || typeof source.name !== "string" ||
          !source.name.trim() || source.name.length > 100 || typeof source.path !== "string" ||
          !path.isAbsolute(source.path) || source.path.length > 4096 ||
          (source.kind !== "file" && source.kind !== "folder")) throw new Error("Invalid project source.");
      return { id: source.id, name: source.name, path: source.path, kind: source.kind as "file" | "folder" };
    });
    return { id: item.id, name: item.name, workspace: item.workspace as string | null, sources };
  });
  const ids = new Set(projects.map((project) => project.id));
  if (ids.size !== projects.length || (value.activeProjectId !== undefined &&
      (typeof value.activeProjectId !== "string" || !ids.has(value.activeProjectId)))) {
    throw new Error("Project registry has duplicate projects or an invalid active project.");
  }
  if (value.desktopProjectsImported !== undefined && value.desktopProjectsImported !== true) {
    throw new Error("Invalid desktop project migration state.");
  }
  return {
    version: 1,
    activeProjectId: value.activeProjectId as string | undefined,
    desktopProjectsImported: value.desktopProjectsImported,
    projects,
  };
}

async function writeRegistry(home: string, registry: ProjectRegistry): Promise<void> {
  await fs.mkdir(home, { recursive: true, mode: 0o700 });
  const file = registryPath(home);
  const temp = file + ".tmp." + process.pid + "." + randomUUID();
  await fs.writeFile(temp, JSON.stringify(registry, null, 2) + "\n", { mode: 0o600, flag: "wx" });
  await fs.rename(temp, file);
  await fs.chmod(file, 0o600);
}

export async function loadProjectRegistry(home: string): Promise<ProjectRegistry> {
  try { return parseRegistry(JSON.parse(await fs.readFile(registryPath(home), "utf8"))); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, projects: [] };
    throw error;
  }
}

export async function updateProjectRegistry<T>(home: string, update: (registry: ProjectRegistry) => T | Promise<T>) {
  return withFileLock(registryPath(home) + ".lock", async () => {
    const registry = await loadProjectRegistry(home);
    const result = await update(registry);
    parseRegistry(registry);
    await writeRegistry(home, registry);
    return { registry, result };
  });
}

export function legacyProjectId(workspace: string): string {
  return "workspace-" + createHash("sha256").update(workspace).digest("hex").slice(0, 20);
}

export function projectNameForWorkspace(workspace: string): string {
  return path.basename(workspace).trim().slice(0, 80) || "Project";
}

export async function importDesktopProjects(home: string, projects: Project[], activeProjectId?: string) {
  return (await updateProjectRegistry(home, (registry) => {
    if (registry.desktopProjectsImported) return;
    for (const project of projects) {
      const index = registry.projects.findIndex((entry) => entry.id === project.id);
      if (index < 0) {
        registry.projects.push(project);
        continue;
      }
      const current = registry.projects[index];
      // The TUI's default entry can already own sessions under this same ID.
      if (current.workspace && current.workspace === project.workspace &&
          current.id === legacyProjectId(current.workspace) &&
          (current.name === projectNameForWorkspace(current.workspace) ||
            current.name === (path.basename(current.workspace) || current.workspace)) && !current.sources.length) {
        registry.projects[index] = project;
      }
    }
    if (!registry.activeProjectId && activeProjectId && registry.projects.some((project) => project.id === activeProjectId)) {
      registry.activeProjectId = activeProjectId;
    }
    registry.desktopProjectsImported = true;
  })).registry;
}

export async function activateProject(home: string, id: string) {
  return (await updateProjectRegistry(home, (registry) => {
    if (!validProjectId.test(id) || !registry.projects.some((project) => project.id === id)) throw new Error("Project no longer exists.");
    registry.activeProjectId = id;
  })).registry;
}
