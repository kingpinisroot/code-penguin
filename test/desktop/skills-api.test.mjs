import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { migrateSkillActivation, migrateSkillPreferences, readSkillActivation, startDesktop } from "../../dist/desktop/server.mjs";

/** A desktop profile with Electron's skill semantics: the user's own skills only. */
function profile(store) {
  return {
    store,
    get: () => (store.skills ? { skills: structuredClone(store.skills) } : {}),
    save: async (update) => {
      if (update.kind === "skill") {
        const entry = { id: update.id, name: update.name, description: update.description ?? "", instructions: update.instructions,
          tags: update.tags ?? [], enabled: update.enabled === "true" || update.enabled === "on" };
        store.skills ??= [];
        const index = store.skills.findIndex(({ id }) => id === update.id);
        if (index >= 0) store.skills[index] = entry;
        else store.skills.push(entry);
      } else if (update.kind === "removeSkill") {
        store.skills = (store.skills ?? []).filter(({ id }) => id !== update.id);
      }
    },
    key: async () => undefined,
    keyStorage: () => true,
  };
}

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "penguin-skills-api-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "penguin-home");
  const user = join(root, "user");
  const one = join(root, "one");
  const two = join(root, "two");
  await Promise.all([mkdir(home), mkdir(user), mkdir(one), mkdir(two)]);
  const previous = { PENGUIN_HOME: process.env.PENGUIN_HOME, HOME: process.env.HOME, CODEX_HOME: process.env.CODEX_HOME };
  process.env.PENGUIN_HOME = home;
  process.env.HOME = user;
  delete process.env.CODEX_HOME;
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const skill = async (location, id, name, body = `Instructions for ${name}.`) => {
    await mkdir(join(location, id), { recursive: true });
    await writeFile(join(location, id, "SKILL.md"), `---\nname: ${name}\ndescription: ${name} skill.\n---\n\n${body}\n`);
  };
  return { root, home, user, one, two, skill };
}

async function open(t, cwd, preferences) {
  const { url, server } = await startDesktop({ cwd, preferences });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const { origin, hash } = new URL(url);
  const headers = { "X-Penguin-Token": hash.slice(1), Origin: origin, "Content-Type": "application/json" };
  return async (path, method = "GET", body) => {
    const response = await fetch(origin + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  };
}

test("the catalog lists each skill once with its source, protects external skills and keeps one global choice across workspaces", { timeout: 30_000 }, async (t) => {
  const { home, user, one, two, skill } = await fixture(t);
  const codex = join(user, ".codex", "skills");
  await skill(codex, "analyze", "Analyze", "SECRET-FREE analyze instructions.");
  await skill(join(codex, ".system"), "skill-creator", "Skill Creator");
  await skill(codex, "code-review", "Codex Review");
  await skill(join(user, ".agents", "skills"), "inspect", "Analyze");
  // A user copy of a built-in that the user had changed: it stays theirs and hides the built-in.
  const store = { skills: [{ id: "code-review", name: "My Review", description: "Mine.", instructions: "Review my way.", tags: [], enabled: true }] };
  const first = await open(t, one, profile(store));
  const second = await open(t, two, profile(store));

  const catalog = (await first("/api/skills")).body;
  assert.equal(catalog.version, 1);
  const byId = Object.fromEntries(catalog.skills.map((entry) => [entry.id, entry]));
  assert.equal(catalog.skills.filter(({ id }) => id === "code-review").length, 1, "one entry per ID");
  assert.deepEqual([byId.ponytail.source.kind, byId.ponytail.editable, byId.ponytail.toggleable], ["builtin", false, true]);
  assert.deepEqual([byId.analyze.source.kind, byId.analyze.scope, byId.analyze.editable], ["codex", "global", false]);
  assert.equal(byId["skill-creator"].source.kind, "codex-system");
  assert.deepEqual([byId["code-review"].source.kind, byId["code-review"].editable], ["penguin", true]);
  assert.deepEqual(byId["code-review"].shadows.map(({ kind }) => kind), ["builtin", "codex"]);
  assert.deepEqual(byId.inspect.sameName, ["analyze"]);
  assert.ok(!JSON.stringify(catalog).includes("SECRET-FREE"), "the list carries no instructions");
  const detail = (await first("/api/skills/analyze")).body.skill;
  assert.match(detail.instructions, /SECRET-FREE analyze instructions/);
  assert.equal(detail.path, join(codex, "analyze", "SKILL.md"));
  assert.equal((await first("/api/skills/missing")).body.code, "skill_not_found");

  // External and built-in skills can be switched but never edited or removed.
  for (const [path, method, body] of [["/api/skills/ponytail", "PUT", { name: "x", instructions: "y", revision: byId.ponytail.revision }],
    ["/api/skills/analyze", "DELETE"], ["/api/skills/skill-creator", "PUT", { name: "x", instructions: "y", revision: "r" }]]) {
    const result = await first(path, method, body);
    assert.equal(result.status, 403, path);
    assert.equal(result.body.code, "skill_protected");
  }
  const legacy = await first("/api/preferences", "PUT", { kind: "removeSkill", id: "ponytail" });
  assert.equal(legacy.status, 403);
  assert.equal(legacy.body.code, "skill_protected");

  // One choice for the profile: switching workspaces keeps it.
  const off = await first("/api/skills/analyze", "PATCH", { enabled: false });
  assert.deepEqual([off.status, off.body.skill.enabled, off.body.skill.state], [200, false, "disabled"]);
  assert.equal((await first("/api/skills/ponytail", "PATCH", { enabled: false })).status, 200);
  const elsewhere = Object.fromEntries((await second("/api/skills")).body.skills.map((entry) => [entry.id, entry]));
  assert.deepEqual([elsewhere.analyze.enabled, elsewhere.analyze.state, elsewhere.ponytail.state], [false, "disabled", "disabled"]);
  const capabilities = (await second("/api/capabilities?runtime=penguin&includeInactive=true")).body.entries;
  assert.equal(capabilities.find(({ id }) => id === "skill:analyze").reason, "user");
  assert.ok(!(await second("/api/commands")).body.commands.some(({ name }) => name === "ponytail"));
  // The legacy toggle flips the same global choice; the capability toggle does too.
  assert.equal((await second("/api/preferences", "PUT", { kind: "toggleSkill", id: "ponytail" })).status, 200);
  assert.equal((await second("/api/capabilities", "PATCH", { runtime: "penguin", id: "skill:analyze", enabled: true })).status, 200);
  const again = Object.fromEntries((await first("/api/skills")).body.skills.map((entry) => [entry.id, entry]));
  assert.deepEqual([again.analyze.state, again.ponytail.state], ["active", "active"]);
  const saved = await readFile(join(home, "skills", "activation.json"), "utf8");
  assert.doesNotMatch(saved, /instructions|SECRET-FREE/);
  assert.deepEqual(Object.keys(JSON.parse(saved).skills).sort(), ["skill:analyze", "skill:ponytail"]);
});

test("user skills are created, edited against a revision and removed; removal clears their choice", { timeout: 30_000 }, async (t) => {
  const { home, user, one, skill } = await fixture(t);
  await skill(join(user, ".codex", "skills"), "analyze", "Analyze");
  const store = {};
  const call = await open(t, one, profile(store));
  const created = await call("/api/skills", "POST", { name: "Release Notes", description: "Draft notes.", instructions: "Summarize changes.", tags: ["docs"] });
  assert.equal(created.status, 201);
  assert.deepEqual([created.body.skill.id, created.body.skill.source.kind, created.body.skill.editable, created.body.skill.instructions],
    ["release-notes", "penguin", true, "Summarize changes."]);
  assert.equal(store.skills.length, 1);
  // IDs already in the catalog, discovered ones included, are never reused.
  assert.equal((await call("/api/skills", "POST", { name: "Release Notes", instructions: "x" })).body.code, "skill_exists");
  assert.equal((await call("/api/skills", "POST", { id: "analyze", name: "Mine", instructions: "x" })).body.code, "skill_exists");
  assert.equal((await call("/api/skills", "POST", { name: "Big", instructions: "x".repeat(10_001) })).body.code, "too_long");

  const stale = await call("/api/skills/release-notes", "PUT", { name: "Release Notes", instructions: "New text.", revision: "0".repeat(64) });
  assert.deepEqual([stale.status, stale.body.code], [409, "revision_conflict"]);
  const edited = await call("/api/skills/release-notes", "PUT", { name: "Release Notes", instructions: "New text.", revision: created.body.skill.revision });
  assert.deepEqual([edited.status, edited.body.skill.instructions], [200, "New text."]);

  assert.equal((await call("/api/skills/release-notes", "PATCH", { enabled: false })).status, 200);
  assert.equal((await readSkillActivation(home)).skills["skill:release-notes"].enabled, false);
  const removed = await call("/api/skills/release-notes", "DELETE");
  assert.deepEqual([removed.status, removed.body.removed], [200, true]);
  assert.deepEqual(store.skills, []);
  assert.equal((await readSkillActivation(home)).skills["skill:release-notes"], undefined);
  assert.equal((await call("/api/skills/release-notes", "DELETE")).body.code, "skill_not_found");

  // Without the desktop profile, user skills cannot be managed, but choices still can.
  const preview = await open(t, one);
  assert.equal((await preview("/api/skills", "POST", { name: "X", instructions: "y" })).body.code, "desktop_required");
  assert.equal((await preview("/api/skills/analyze", "PATCH", { enabled: false })).status, 200);
});

test("migration keeps the user's skills, drops unchanged built-in copies and folds legacy choices into the global store", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "penguin-skills-migrate-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const prefs = { skills: [
    { id: "ponytail", name: "Ponytail", description: "Make the smallest complete change and verify it.",
      instructions: "Find the smallest change that fully solves the user's task. Read the affected code and callers first, reuse existing patterns, and avoid unrelated changes or new abstractions. Preserve safety and validation. Run a focused check and report what you verified and any remaining risk.",
      enabled: false },
    { id: "code-review", name: "Code Review", description: "Changed.", instructions: "My own review rules.", enabled: true },
    { id: "mine", name: "Mine", description: "", instructions: "Do it my way.", enabled: true },
  ] };
  const result = migrateSkillPreferences(prefs);
  assert.equal(result.changed, true);
  // Unchanged built-in copies return to Penguin; built-ins the user had removed stay off.
  assert.deepEqual(prefs.skills.map(({ id }) => id), ["code-review", "mine"]);
  assert.deepEqual(result.disabled.sort(), ["debug-assist", "ponytail", "refactor"]);
  assert.deepEqual(migrateSkillPreferences(prefs), { changed: false, disabled: [] });

  // Legacy per-workspace choices: disabled anywhere stays disabled; a Codex opt-in keeps its revision.
  const home = join(root, "home");
  await mkdir(join(home, "capabilities"), { recursive: true });
  await writeFile(join(home, "capabilities", "a.penguin.json"), JSON.stringify({ "skill:x": false, "skill:y": "rev-y", "mcp:docs": false }));
  await writeFile(join(home, "capabilities", "b.codex.json"), JSON.stringify({ "skill:x": "rev-x", "skill:z": false }));
  await migrateSkillActivation(home, result.disabled);
  const activation = await readSkillActivation(home);
  const state = Object.fromEntries(Object.entries(activation.skills).map(([id, entry]) => [id, entry.enabled ? entry.revision ?? true : false]));
  assert.deepEqual(state, { "skill:x": false, "skill:y": "rev-y", "skill:z": false, "skill:ponytail": false, "skill:debug-assist": false, "skill:refactor": false });
  assert.equal(activation.migrated, true);
  // Idempotent, and an existing choice is never overwritten.
  await writeFile(join(home, "capabilities", "c.penguin.json"), JSON.stringify({ "skill:y": false }));
  await migrateSkillActivation(home, ["x"]);
  assert.equal((await readSkillActivation(home)).skills["skill:y"].enabled, true);
});

test("colon-namespaced plugin skills support GET detail, block edits/toggles cleanly, and reject invalid IDs", { timeout: 30_000 }, async (t) => {
  const { root, one } = await fixture(t);
  const pluginSrc = join(root, "egm-plugin");
  await mkdir(join(pluginSrc, ".claude-plugin"), { recursive: true });
  await mkdir(join(pluginSrc, "skills", "egm"), { recursive: true });
  await writeFile(join(pluginSrc, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "egm", version: "1.0.0" }));
  await writeFile(join(pluginSrc, "skills", "egm", "SKILL.md"),
    "---\nname: egm\ndescription: Dual memory pass.\n---\nDetailed EGM instructions.\n");

  const call = await open(t, one, profile({}));
  const installed = await call("/api/plugins/install", "POST", { path: pluginSrc });
  assert.equal(installed.status, 201);
  assert.equal((await call("/api/plugins/egm/permissions", "PUT", { granted: installed.body.plugin.permissions })).status, 200);
  assert.equal((await call("/api/plugins/egm", "PATCH", { enabled: true })).status, 200);

  const detail = await call("/api/skills/egm%3Aegm");
  assert.equal(detail.status, 200);
  assert.equal(detail.body.skill.id, "egm:egm");
  assert.match(detail.body.skill.instructions, /Detailed EGM instructions\./);

  const toggle = await call("/api/skills/egm%3Aegm", "PATCH", { enabled: false });
  assert.equal(toggle.status, 409);
  assert.equal(toggle.body.code, "skill_not_toggleable");

  const edit = await call("/api/skills/egm%3Aegm", "PUT", {
    name: "x", instructions: "y", revision: detail.body.skill.revision,
  });
  assert.equal(edit.status, 403);
  assert.equal(edit.body.code, "skill_protected");

  const remove = await call("/api/skills/egm%3Aegm", "DELETE");
  assert.equal(remove.status, 403);
  assert.equal(remove.body.code, "skill_protected");

  const createNamespaced = await call("/api/skills", "POST", {
    id: "egm:egm", name: "Bad", instructions: "Do not allow colons in created skill IDs.",
  });
  assert.equal(createNamespaced.status, 400);
  assert.equal(createNamespaced.body.code, "invalid_parameter");

  const malformed = await call("/api/skills/%E0%A4%A");
  assert.equal(malformed.status, 400);
  assert.equal(malformed.body.code, "invalid_parameter");
});
