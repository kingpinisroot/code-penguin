// Integration tests for the production MemoryFileManager
// (src/memory/filesystem.ts): project-vs-user precedence, missing files,
// read failures, and save/load round-trips. User memory is resolved through
// process.env.HOME at call time, so each test points HOME at a temp dir.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { MemoryFileManager } from "../../src/memory/filesystem.ts";
import { MEMORY_FILES } from "../../src/memory/index.ts";
import { executeTool } from "../../src/tools/index.ts";

async function tempDir(t, prefix = "penguin-memory-") {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

/** Point HOME at a fresh temp dir for the duration of one test. */
async function useTempHome(t) {
  const home = await tempDir(t, "penguin-home-");
  const savedHome = process.env.HOME;
  const savedProfile = process.env.USERPROFILE;
  process.env.HOME = home;
  delete process.env.USERPROFILE;
  t.after(() => {
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    if (savedProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = savedProfile;
  });
  return home;
}

async function writeUserFile(home, name, content) {
  await fs.mkdir(path.join(home, ".penguin"), { recursive: true });
  await fs.writeFile(path.join(home, ".penguin", name), content, "utf8");
}

test("loadMemoryFiles reads both project files", async (t) => {
  const project = await tempDir(t);
  await useTempHome(t);
  await fs.writeFile(path.join(project, "PENGUIN.md"), "# Project\nUse TypeScript.", "utf8");
  await fs.writeFile(path.join(project, "AGENTS.md"), "# Agents\nBe careful.", "utf8");

  const files = await new MemoryFileManager().loadMemoryFiles(project);

  assert.deepEqual(files, {
    "PENGUIN.md": "# Project\nUse TypeScript.",
    "AGENTS.md": "# Agents\nBe careful.",
  });
  assert.deepEqual([...MEMORY_FILES], ["PENGUIN.md", "AGENTS.md"]);
});

test("project memory wins over user memory per file, with user fallback for missing files", async (t) => {
  const project = await tempDir(t);
  const home = await useTempHome(t);
  await fs.writeFile(path.join(project, "PENGUIN.md"), "project penguin", "utf8");
  await writeUserFile(home, "PENGUIN.md", "user penguin");
  await writeUserFile(home, "AGENTS.md", "user agents");

  const files = await new MemoryFileManager().loadMemoryFiles(project);

  assert.equal(files["PENGUIN.md"], "project penguin");
  assert.equal(files["AGENTS.md"], "user agents");
});

test("loadMemoryFiles falls back to ~/.penguin when the project has no files", async (t) => {
  const project = await tempDir(t);
  const home = await useTempHome(t);
  await writeUserFile(home, "PENGUIN.md", "home penguin");
  await writeUserFile(home, "AGENTS.md", "home agents");

  const files = await new MemoryFileManager().loadMemoryFiles(project);

  assert.deepEqual(files, {
    "PENGUIN.md": "home penguin",
    "AGENTS.md": "home agents",
  });
});

test("loadMemoryFiles returns an empty object when nothing exists", async (t) => {
  const project = await tempDir(t);
  await useTempHome(t);

  const files = await new MemoryFileManager().loadMemoryFiles(project);

  assert.deepEqual(files, {});
});

test("a project memory path that cannot be read falls back to user memory", async (t) => {
  const project = await tempDir(t);
  const home = await useTempHome(t);
  // A directory named PENGUIN.md: tryReadFile must swallow the read error.
  await fs.mkdir(path.join(project, "PENGUIN.md"));
  await writeUserFile(home, "PENGUIN.md", "user fallback");

  const files = await new MemoryFileManager().loadMemoryFiles(project);

  assert.equal(files["PENGUIN.md"], "user fallback");
});

test("loadMemoryFiles still loads project files when HOME is unavailable", async (t) => {
  const project = await tempDir(t);
  const savedHome = process.env.HOME;
  const savedProfile = process.env.USERPROFILE;
  delete process.env.HOME;
  delete process.env.USERPROFILE;
  t.after(() => {
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    if (savedProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = savedProfile;
  });
  await fs.writeFile(path.join(project, "PENGUIN.md"), "project only", "utf8");

  const files = await new MemoryFileManager().loadMemoryFiles(project);

  assert.deepEqual(files, { "PENGUIN.md": "project only" });
});

test("saveMemoryFile writes and overwrites a project memory file", async (t) => {
  const project = await tempDir(t);
  await useTempHome(t);
  const manager = new MemoryFileManager();

  await manager.saveMemoryFile(project, "first version", "PENGUIN.md");
  assert.equal(await fs.readFile(path.join(project, "PENGUIN.md"), "utf8"), "first version");

  await manager.saveMemoryFile(project, "second version\nwith newline\n", "PENGUIN.md");
  const onDisk = await fs.readFile(path.join(project, "PENGUIN.md"), "utf8");
  assert.equal(onDisk, "second version\nwith newline\n");

  const loaded = await manager.loadMemoryFiles(project);
  assert.equal(loaded["PENGUIN.md"], onDisk);
});

test("getMemoryPath composes the project directory with the requested name", async (t) => {
  const project = await tempDir(t);
  const manager = new MemoryFileManager();

  assert.equal(manager.getMemoryPath(project, "PENGUIN.md"), path.join(project, "PENGUIN.md"));
  assert.equal(
    manager.getMemoryPath(project, "AGENTS.md"),
    path.join(project, "AGENTS.md"),
  );
});

test("loadMemoryFiles preserves large content without truncation", async (t) => {
  const project = await tempDir(t);
  await useTempHome(t);
  const content = "x".repeat(64 * 1024) + "\nend\n";
  await fs.writeFile(path.join(project, "PENGUIN.md"), content, "utf8");

  const files = await new MemoryFileManager().loadMemoryFiles(project);

  assert.equal(files["PENGUIN.md"].length, content.length);
  assert.equal(files["PENGUIN.md"], content);
});

test("saveMemoryFile rejects traversal names, oversized content, and symlinks", async (t) => {
  const project = await tempDir(t);
  await useTempHome(t);
  const manager = new MemoryFileManager();

  await assert.rejects(
    manager.saveMemoryFile(project, "owned", "../outside.txt"),
    /Unsupported memory file/,
  );
  await assert.rejects(
    manager.saveMemoryFile(project, "x".repeat(128 * 1024 + 1), "PENGUIN.md"),
    /exceeds 131072 bytes/,
  );

  const outside = path.join(await tempDir(t), "outside.txt");
  await fs.writeFile(outside, "do not overwrite", "utf8");
  await fs.symlink(outside, path.join(project, "PENGUIN.md"));
  await assert.rejects(
    manager.saveMemoryFile(project, "new", "PENGUIN.md"),
    /symlinked memory file/,
  );
  assert.equal(await fs.readFile(outside, "utf8"), "do not overwrite");
  assert.deepEqual(await manager.loadMemoryFiles(project), {});
});

test("agent memory tools create, search, read and safely update curated Markdown", async (t) => {
  const project = await tempDir(t);
  const context = { workspace: project };

  await executeTool("memoryWrite", {
    name: "architecture.md",
    content: "# Architecture\n\nThe session store uses append-only JSONL files.",
  }, context);
  await executeTool("memoryWrite", {
    name: "commands.md",
    content: "# Commands\n\nRun the CLI with npm start.",
  }, context);

  const results = await executeTool("memorySearch", { query: "append-only session store" }, context);
  assert.equal(results.length, 1);
  assert.equal(results[0].path, ".penguin/memory/architecture.md");
  assert.match(results[0].matches.join("\n"), /append-only JSONL/);
  assert.match((await executeTool("memoryRead", { name: "architecture.md" }, context)).content, /session store/);

  await executeTool("memoryWrite", { name: "architecture.md", content: "# Architecture\n\nUpdated fact." }, context);
  assert.equal(await fs.readFile(path.join(project, ".penguin/memory/architecture.md"), "utf8"), "# Architecture\n\nUpdated fact.");
  assert.deepEqual(await executeTool("memorySearch", { query: "" }, context), [
    { path: ".penguin/memory/architecture.md", matches: [] },
    { path: ".penguin/memory/commands.md", matches: [] },
  ]);
  await assert.rejects(executeTool("memoryWrite", { name: "../outside.md", content: "bad" }, context), /Invalid memory note name/);
  await assert.rejects(executeTool("memoryWrite", { name: "new.md", content: "bad" }, { ...context, readOnly: true }), /read-only/);
});

test("Markdown Brain refuses symlinked storage directories and note files", async (t) => {
  const project = await tempDir(t);
  const outside = await tempDir(t);
  const manager = new MemoryFileManager();
  await fs.mkdir(path.join(project, ".penguin", "memory"), { recursive: true });
  await fs.writeFile(path.join(outside, "linked.md"), "protected", "utf8");
  await fs.symlink(path.join(outside, "linked.md"), path.join(project, ".penguin", "memory", "linked.md"));
  await assert.rejects(manager.readBrainFile(project, "linked.md"), /regular file/);
  await assert.rejects(manager.writeBrainFile(project, "changed", "linked.md"), /non-regular/);
  assert.equal(await fs.readFile(path.join(outside, "linked.md"), "utf8"), "protected");
});

test("Markdown Brain supports a distinct safe directory per project", async (t) => {
  const workspace = await tempDir(t);
  const manager = new MemoryFileManager(".penguin/projects/project-one/memory");
  await manager.writeBrainFile(workspace, "# One", "one.md");
  assert.equal(await manager.readBrainFile(workspace, "one.md"), "# One");
  assert.deepEqual(await manager.listBrainFiles(workspace), ["one.md"]);
  assert.equal(manager.getBrainPath("one.md"), ".penguin/projects/project-one/memory/one.md");
});

test("createBrainFile adds a note but never replaces a file or follows a link at its name", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "penguin-memory-create-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const manager = new MemoryFileManager();
  const created = await manager.createBrainFile(root, "first\n", "facts.md");
  assert.equal(created, path.join(root, ".penguin", "memory", "facts.md"));
  await assert.rejects(manager.createBrainFile(root, "second\n", "facts.md"), { code: "EEXIST" });
  assert.equal(await fs.readFile(created, "utf8"), "first\n");
  const outside = path.join(root, "outside.txt");
  await fs.writeFile(outside, "keep\n");
  await fs.symlink(outside, path.join(root, ".penguin", "memory", "linked.md"));
  await assert.rejects(manager.createBrainFile(root, "evil\n", "linked.md"), { code: "EEXIST" });
  assert.equal(await fs.readFile(outside, "utf8"), "keep\n");
  await assert.rejects(manager.createBrainFile(root, "x", "../escape.md"), /Invalid memory note name/);
  assert.deepEqual((await fs.readdir(path.join(root, ".penguin", "memory"))).sort(), ["facts.md", "linked.md"], "no temporary files are left");
});

test("prompt files come from the git root down to the workspace and the active folders, with other agents' files as fallback", async (t) => {
  const repo = await tempDir(t, "penguin-repo-");
  await useTempHome(t);
  await fs.mkdir(path.join(repo, ".git"));
  const workspace = path.join(repo, "packages", "app");
  await fs.mkdir(path.join(workspace, "src", "ui"), { recursive: true });
  await fs.writeFile(path.join(repo, "AGENTS.md"), "root rules", "utf8");
  await fs.writeFile(path.join(repo, "CLAUDE.md"), "ignored: the root has AGENTS.md", "utf8");
  await fs.writeFile(path.join(repo, "packages", "GEMINI.md"), "packages via gemini", "utf8");
  await fs.writeFile(path.join(workspace, "CLAUDE.md"), "app via claude", "utf8");
  await fs.writeFile(path.join(workspace, "src", "AGENTS.md"), "src rules", "utf8");
  await fs.writeFile(path.join(workspace, "src", "ui", "AGENTS.md"), "ui rules", "utf8");

  const manager = new MemoryFileManager();
  const { project } = await manager.loadPromptFiles(workspace, undefined, true, true);
  assert.deepEqual(Object.entries(project), [
    ["../../AGENTS.md", "root rules"],
    ["../GEMINI.md", "packages via gemini"],
    ["CLAUDE.md", "app via claude"],
  ]);

  const nested = await manager.loadPromptFiles(workspace, undefined, true, true, ["src/ui/button.ts", "../outside.ts"]);
  assert.deepEqual(Object.keys(nested.project), ["../../AGENTS.md", "../GEMINI.md", "CLAUDE.md", "src/AGENTS.md", "src/ui/AGENTS.md"]);
  assert.equal(nested.project["src/ui/AGENTS.md"], "ui rules");

  const denied = await manager.loadPromptFiles(workspace, undefined, true, true, ["src/ui/button.ts"],
    (file) => file.endsWith(path.join("src", "ui", "AGENTS.md")));
  assert.equal(denied.project["src/ui/AGENTS.md"], undefined);

  // Project files off means none of them, from any folder.
  assert.deepEqual((await manager.loadPromptFiles(workspace, undefined, false, true, ["src/ui/button.ts"])).project, {});
});

test("the nested folder limit counts folders with instructions and keeps those of the newest paths", async (t) => {
  await useTempHome(t);
  const workspace = await tempDir(t, "penguin-nested-");
  const folder = (index) => `m${String(index).padStart(2, "0")}`;
  for (let index = 0; index < 18; index++) {
    await fs.mkdir(path.join(workspace, folder(index), "src"), { recursive: true });
    await fs.writeFile(path.join(workspace, folder(index), "src", "AGENTS.md"), `rules ${index}`, "utf8");
  }
  const load = (indexes) => new MemoryFileManager().loadPromptFiles(workspace, undefined, true, true,
    indexes.map((index) => `${folder(index)}/src/a.ts`));
  const names = (indexes) => indexes.map((index) => `${folder(index)}/src/AGENTS.md`);
  const range = (from, to) => Array.from({ length: to - from }, (_, index) => from + index);

  // Sixteen folders with instructions fit, although their sixteen parent folders have none.
  const fitting = await load(range(0, 16));
  assert.deepEqual([Object.keys(fitting.project), fitting.omitted], [names(range(0, 16)), false]);
  const over = await load(range(0, 18));
  assert.deepEqual([Object.keys(over.project), over.omitted], [names(range(2, 18)), true]);
  // Touched again, the oldest folder is the newest.
  const again = await load([...range(1, 18), 0]);
  assert.deepEqual(Object.keys(again.project), names([0, ...range(3, 18)]));
});
