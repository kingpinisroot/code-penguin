import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { discoverCodexSkills } from "../../src/skills/codex.ts";
import { loadSkill } from "../../src/tools/skills.ts";

test("untrusted project skills are listed with their display name but cannot be invoked", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "penguin-codex-untrusted-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const home = join(root, "home");
  const repo = join(root, "repo");
  await mkdir(join(repo, ".git"), { recursive: true });
  const folder = join(repo, ".agents", "skills", "project-notes");
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, "SKILL.md"),
    "---\nname: Project Notes\ndescription: Project-only guidance.\n---\n\nUse the project conventions.\n");
  const options = { workspace: repo, env: { HOME: home } };
  const untrusted = await discoverCodexSkills({ ...options, trustProject: false });
  const listed = untrusted.find(({ id }) => id === "project-notes");
  assert.equal(listed?.name, "Project Notes");
  assert.equal(listed?.trusted, false);
  assert.equal(listed?.allowImplicit, false);
  assert.throws(() => loadSkill({ id: "project-notes" }, untrusted), /available skill ID/);
  const trusted = await discoverCodexSkills({ ...options, trustProject: true });
  assert.equal(trusted.find(({ id }) => id === "project-notes")?.trusted, true);
});

test("Codex discovery respects trust, local precedence, aliases, and invocation policies", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "penguin-codex-catalog-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const home = join(root, "home");
  const codex = join(root, "codex-home");
  const repo = join(root, "repo");
  const workspace = join(repo, "nested");
  await mkdir(join(repo, ".git"), { recursive: true });
  const create = async (location, id, note, frontMatter = "") => {
    const folder = join(location, id);
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, "SKILL.md"),
      `---\nname: ${id}\ndescription: >\n  This is a catalog fixture.\n  It supports multiple lines.\n${frontMatter}---\n\n${note}\n`);
    return folder;
  };
  await create(join(home, ".agents/skills"), "audit-notes", "User instructions");
  await create(join(repo, ".agents/skills"), "audit-notes", "Repository instructions");
  await create(join(workspace, ".agents/skills"), "audit-notes", "Nearest repository instructions");
  await create(join(workspace, ".agents/skills"), "native-skill", "Native configuration wins");
  await create(join(root, ".agents/skills"), "outside-repo", "Do not search above the repo");
  const custom = await create(join(codex, "skills"), "user-notes", "User skills remain available");
  await symlink(custom, join(codex, "skills", "user-notes-link"));
  const explicit = await create(join(codex, "skills"), "slash-notes", "Explicit user skill");
  await mkdir(join(explicit, "agents"));
  await writeFile(join(explicit, "agents/openai.yaml"), "policy:\n  allow_implicit_invocation: false\n");
  await create(join(codex, "skills"), "manual-notes", "Explicit skill marker", "disable-model-invocation: true\n");
  await symlink(explicit, join(workspace, ".agents/skills", "external-skill"));
  const options = { workspace, env: { HOME: home, CODEX_HOME: codex } };
  const discover = (trustProject) => discoverCodexSkills({ ...options, trustProject }, ["native-skill"]);
  const trusted = await discover(true);
  const local = trusted.find(({ id }) => id === "audit-notes");
  assert.equal(local.instructions, "Nearest repository instructions");
  assert.equal(local.description, "This is a catalog fixture. It supports multiple lines.");
  assert.equal((await discover(false)).find(({ id }) => id === "audit-notes").instructions, "User instructions");
  const denied = await discoverCodexSkills({ ...options, trustProject: true, isPathDenied: (file) => file === local.sourcePath });
  assert.equal(denied.find(({ id }) => id === "audit-notes").instructions, "Repository instructions");
  assert.equal(trusted.filter(({ id }) => id === "audit-notes").length, 1);
  assert.ok(trusted.some(({ id }) => id === "user-notes"));
  for (const id of ["native-skill", "outside-repo", "user-notes-link", "external-skill"]) {
    assert.ok(!trusted.some((skill) => skill.id === id));
  }
  for (const id of ["slash-notes", "manual-notes"]) {
    assert.equal(trusted.find((item) => item.id === id).allowImplicit, false);
    assert.throws(() => loadSkill({ id }, trusted), /available skill ID/);
  }
  assert.equal(loadSkill({ id: "audit-notes" }, trusted).instructions, local.instructions);
});

test("Codex discovery reads ~/.codex/skills and its bundled .system folder, tags locations and reports shadowed copies", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "penguin-codex-locations-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const home = join(root, "home");
  const workspace = join(root, "work");
  await mkdir(workspace, { recursive: true });
  const create = async (location, id, name) => {
    const folder = join(location, id);
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, "SKILL.md"), `---\nname: ${name}\ndescription: ${name} skill.\n---\n\nInstructions for ${name}.\n`);
  };
  const codexSkills = join(home, ".codex", "skills");
  await create(codexSkills, "analyze", "Analyze");
  await create(join(codexSkills, ".system"), "skill-creator", "Skill Creator");
  // The user's own copy wins over Codex's bundled one, and ~/.agents wins over both.
  await create(join(codexSkills, ".system"), "analyze", "Bundled Analyze");
  await create(join(home, ".agents", "skills"), "deploy", "Agents Deploy");
  await create(codexSkills, "deploy", "Codex Deploy");
  // A native (configured) ID hides a discovered one.
  await create(codexSkills, "ponytail", "Codex Ponytail");

  const shadowed = [];
  const skills = await discoverCodexSkills({ workspace, env: { HOME: home }, shadowed }, ["ponytail"]);
  const byId = Object.fromEntries(skills.map((skill) => [skill.id, skill]));
  assert.deepEqual(Object.keys(byId).sort(), ["analyze", "deploy", "skill-creator"]);
  assert.equal(byId.analyze.location, "codex");
  assert.equal(byId.analyze.name, "Analyze");
  assert.equal(byId["skill-creator"].location, "codex-system");
  assert.equal(byId.deploy.location, "agents");
  assert.deepEqual(shadowed.map(({ id, location, name }) => [id, location, name]).sort(),
    [["analyze", "codex-system", "Bundled Analyze"], ["deploy", "codex", "Codex Deploy"], ["ponytail", "codex", "Codex Ponytail"]]);
  // Without a collector, nothing changes for existing callers.
  assert.deepEqual((await discoverCodexSkills({ workspace, env: { HOME: home } }, ["ponytail"])).map(({ id }) => id).sort(),
    ["analyze", "deploy", "skill-creator"]);
  // CODEX_HOME moves both folders.
  const moved = await discoverCodexSkills({ workspace, env: { HOME: join(root, "elsewhere"), CODEX_HOME: join(home, ".codex") } });
  assert.deepEqual(moved.map(({ id, location }) => [id, location]).sort(), [["analyze", "codex"], ["deploy", "codex"], ["ponytail", "codex"], ["skill-creator", "codex-system"]]);
});
