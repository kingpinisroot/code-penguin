import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { activePluginComponents, PluginRegistry, validatePluginManifest } from "../../src/plugins/index.ts";
import { commandCatalog, parseSlashPrompt } from "../../src/desktop/chat.ts";

const tempRoots = [];
async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "penguin-plugin-test-"));
  tempRoots.push(root);
  const source = path.join(root, "source");
  await mkdir(source);
  await writeFile(path.join(source, "penguin-plugin.json"), JSON.stringify({
    manifestVersion: 1,
    id: "sample-plugin",
    name: "Sample Plugin",
    version: "1.2.3",
    description: "Test plugin",
    compatibility: { minPenguinVersion: "0.2.0", maxPenguinVersion: "0.9.0" },
    permissions: ["tools.register"],
    contributes: ["tools", "commands"],
  }));
  await writeFile(path.join(source, "index.js"), "export const value = 1;\n");
  return { root, source, registry: new PluginRegistry(path.join(root, "state")) };
}

test.after(async () => {
  await Promise.all(tempRoots.map((root) => rm(root, { recursive: true, force: true })));
});

test("Claude Markdown plugins require grants and expose namespaced skills and helpers without loading foreign hooks", async () => {
  const { root, registry } = await fixture();
  const source = path.join(root, "claude");
  for (const dir of [".claude-plugin", "commands", "skills/lint", "agents", "hooks"]) {
    await mkdir(path.join(source, dir), { recursive: true });
  }
  await writeFile(path.join(source, ".claude-plugin/plugin.json"), JSON.stringify({ name: "example-tools", version: "1.0.0" }));
  await writeFile(path.join(source, "commands/check.md"), "Check the selected code.");
  await writeFile(path.join(source, "skills/lint/SKILL.md"), "---\nname: Lint\ndescription: Check style.\n---\nRead the code for style issues.");
  await writeFile(path.join(source, "agents/reader.md"), "---\ndescription: Review findings\n---\nSummarize code references.");
  await writeFile(path.join(source, "hooks/hooks.json"), "{}");
  const installed = await registry.install(source);
  assert.equal(installed.format, "claude-code");
  assert.deepEqual(installed.ignored, ["hooks"]);
  assert.deepEqual(activePluginComponents(await registry.list()).skills, []);
  await registry.setPermissions(installed.id, ["commands.register", "agents.register"]);
  await registry.setEnabled(installed.id, true);
  const plugins = await registry.list();
  const components = activePluginComponents(plugins);
  assert.equal(components.agents[0].name, "example-tools:reader");
  assert.equal(components.hooks.length, 0);
  assert.equal(commandCatalog([], plugins).find(({ name }) => name === "example-tools:lint").skillId, "example-tools:lint");
  assert.deepEqual(parseSlashPrompt("/example-tools:check source"), { name: "example-tools:check", args: "source" });
});

test("native shell hooks require both grants and disappear when the plugin is disabled", async () => {
  const { source, registry } = await fixture();
  const file = path.join(source, "penguin-plugin.json");
  const info = JSON.parse(await readFile(file, "utf8"));
  Object.assign(info, { contributes: ["hooks"], permissions: ["hooks.register"], hooks: [{ event: "pre_tool", command: "true" }] });
  assert.throws(() => validatePluginManifest(info), /shell.execute/);
  info.permissions.push("shell.execute");
  await writeFile(file, JSON.stringify(info));
  const installed = await registry.install(source);
  await registry.setPermissions(installed.id, info.permissions);
  await registry.setEnabled(installed.id, true);
  assert.equal(activePluginComponents(await registry.list()).hooks[0].command, "true");
  await registry.setEnabled(installed.id, false);
  assert.deepEqual(activePluginComponents(await registry.list()).hooks, []);
});
test("plugin install, permission grant, enable, and uninstall are persisted without touching source", async () => {
  const { root, source, registry } = await fixture();
  const installed = await registry.install(source);
  assert.equal(installed.id, "sample-plugin");
  assert.equal(installed.enabled, false);
  assert.deepEqual(installed.contributes, ["tools", "commands"]);
  await assert.rejects(registry.setEnabled(installed.id, true), /Grant every requested plugin permission/);
  await registry.setPermissions(installed.id, ["tools.register"]);
  assert.equal((await registry.setEnabled(installed.id, true)).enabled, true);
  assert.equal(await readFile(path.join(root, "state", "plugins", installed.id, "index.js"), "utf8"), "export const value = 1;\n");
  await registry.uninstall(installed.id);
  assert.deepEqual(await registry.list(), []);
  assert.equal(await readFile(path.join(source, "index.js"), "utf8"), "export const value = 1;\n");
});

test("plugin manifests reject unknown permissions and incompatible plugins cannot be enabled", async () => {
  assert.throws(() => validatePluginManifest({
    manifestVersion: 1, id: "x", name: "X", version: "1.0.0", permissions: ["arbitrary.exec"],
  }), /permissions must be unique supported values/);
  const { source, registry } = await fixture();
  const manifestPath = path.join(source, "penguin-plugin.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  manifest.compatibility.minPenguinVersion = "0.9.0";
  await writeFile(manifestPath, JSON.stringify(manifest));
  const installed = await registry.install(source);
  assert.equal(installed.compatible, false);
  await registry.setPermissions(installed.id, ["tools.register"]);
  await assert.rejects(registry.setEnabled(installed.id, true), /Requires Penguin 0\.9\.0 or newer/);
});

test("plugin installation rejects symbolic links instead of copying outside files", async () => {
  const { root, source, registry } = await fixture();
  const outside = path.join(root, "outside.txt");
  await writeFile(outside, "outside");
  await symlink(outside, path.join(source, "linked.txt"));
  await assert.rejects(registry.install(source), /cannot contain symbolic links/);
  assert.deepEqual(await registry.list(), []);
});

test("plugin installation revalidates the copied definition before publication", async t => {
  const { source, registry } = await fixture();
  const fs = (await import("node:fs/promises")).default;
  const readdir = fs.readdir;
  t.mock.method(fs, "readdir", async (dir, options) => {
    if (dir === source) {
      const file = path.join(source, "penguin-plugin.json");
      const manifest = JSON.parse(await readFile(file, "utf8"));
      await writeFile(file, JSON.stringify({ ...manifest, name: "Changed after validation" }));
    }
    return readdir(dir, options);
  });
  await assert.rejects(registry.install(source), /changed during installation/);
  assert.deepEqual(await registry.list(), []);
});
