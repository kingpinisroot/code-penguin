import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createSession, listSessions } from "../../src/sessions/index.ts";

const root = path.dirname(fileURLToPath(import.meta.url));
const registryModule = pathToFileURL(path.resolve(root, "../../src/projects/index.ts")).href;
const { activateProject, importDesktopProjects, legacyProjectId, loadProjectRegistry, updateProjectRegistry } = await import(registryModule);

test("desktop projects migrate once and cross-process updates preserve activation", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "penguin-projects-"));
  try {
    const projects = [
      { id: "one", name: "One", workspace: "/tmp/one", sources: [] },
      { id: "two", name: "Two", workspace: "/tmp/two", sources: [] },
    ];
    await importDesktopProjects(home, projects, "one");
    await activateProject(home, "two");
    await importDesktopProjects(home, [{ ...projects[0], name: "Stale desktop cache" }], "one");
    const registry = await loadProjectRegistry(home);
    assert.equal(registry.activeProjectId, "two");
    assert.equal(registry.projects[0].name, "One");
  } finally { await fs.rm(home, { recursive: true, force: true }); }
});

test("desktop migration merges into a registry initialized by the TUI and retains IDs and sources", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "penguin-projects-"));
  try {
    const workspace = "/tmp/first";
    const seed = { id: legacyProjectId(workspace), name: "first", workspace, sources: [] };
    const desktopProject = {
      ...seed, name: "First Project",
      sources: [{ id: "reference", name: "Reference", path: "/tmp/reference.md", kind: "file" }],
    };
    const secondProject = { id: "desktop_other", name: "Other", workspace: "/tmp/other", sources: [] };
    await updateProjectRegistry(home, (registry) => {
      registry.projects = [seed];
      registry.activeProjectId = seed.id;
    });
    const tuiSession = await createSession({ penguinHome: home, workspace, projectId: seed.id, model: "mock" });
    const desktopSession = await createSession({
      penguinHome: home, workspace: secondProject.workspace, projectId: secondProject.id, model: "mock",
    });

    await importDesktopProjects(home, [desktopProject, secondProject], secondProject.id);
    const registry = await loadProjectRegistry(home);
    assert.deepEqual(registry.projects, [desktopProject, secondProject]);
    assert.equal(registry.activeProjectId, seed.id);
    for (const session of [tuiSession, desktopSession]) {
      const sessions = await listSessions({ penguinHome: home, projectId: session.projectId });
      assert.deepEqual(sessions.map(({ id }) => id), [session.id]);
    }
    const legacy = await createSession({ penguinHome: home, workspace: secondProject.workspace, model: "mock" });
    const migrated = await listSessions({ penguinHome: home, projectId: secondProject.id, projects: registry.projects });
    assert.deepEqual(new Set(migrated.map(({ id }) => id)), new Set([legacy.id, desktopSession.id]));
  } finally { await fs.rm(home, { recursive: true, force: true }); }
});

test("desktop migration preserves newer shared records and never restores deleted projects from preferences", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "penguin-projects-"));
  try {
    const shared = { id: "one", name: "Shared edit", workspace: "/tmp/one", sources: [] };
    const legacy = { ...shared, name: "Cached Desktop name" };
    const second = { id: "two", name: "Two", workspace: "/tmp/two", sources: [] };
    await updateProjectRegistry(home, (registry) => {
      registry.projects = [shared];
      registry.activeProjectId = shared.id;
    });
    await importDesktopProjects(home, [legacy, second], second.id);
    assert.deepEqual((await loadProjectRegistry(home)).projects, [shared, second]);

    await updateProjectRegistry(home, (registry) => {
      registry.projects = [];
      delete registry.activeProjectId;
    });
    await importDesktopProjects(home, [legacy, second], second.id);
    const registry = await loadProjectRegistry(home);
    assert.deepEqual(registry.projects, []);
    assert.equal(registry.activeProjectId, undefined);
  } finally { await fs.rm(home, { recursive: true, force: true }); }
});

test("desktop project IDs with underscores survive migration and activation", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "penguin-projects-"));
  try {
    const project = { id: "legacy_project_1", name: "Legacy".repeat(16), workspace: "/tmp/legacy", sources: [] };
    await importDesktopProjects(home, [project], project.id);
    await activateProject(home, project.id);
    const registry = await loadProjectRegistry(home);
    assert.equal(registry.activeProjectId, project.id);
    assert.deepEqual(registry.projects, [project]);
  } finally { await fs.rm(home, { recursive: true, force: true }); }
});

test("project registry serializes concurrent changes and rejects invalid activation", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "penguin-projects-"));
  try {
    await Promise.all(Array.from({ length: 8 }, (_, index) => updateProjectRegistry(home, (registry) => {
      registry.projects.push({ id: "project-" + index, name: "Project " + index, workspace: "/tmp/" + index, sources: [] });
    })));
    await assert.rejects(activateProject(home, "missing"), /no longer exists/i);
    assert.equal((await loadProjectRegistry(home)).projects.length, 8);
    await assert.rejects(updateProjectRegistry(home, (registry) => {
      registry.projects[0].sources = [{ id: "bad", name: "Bad", path: "relative", kind: "file" }];
    }), /Invalid project source/);
  } finally { await fs.rm(home, { recursive: true, force: true }); }
});
