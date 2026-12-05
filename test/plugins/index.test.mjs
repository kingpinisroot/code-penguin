import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { PluginRegistry, validatePluginManifest } from "../../src/plugins/index.ts";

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
  manifest.compatibility.minPenguinVersion = "0.3.0";
  await writeFile(manifestPath, JSON.stringify(manifest));
  const installed = await registry.install(source);
  assert.equal(installed.compatible, false);
  await registry.setPermissions(installed.id, ["tools.register"]);
  await assert.rejects(registry.setEnabled(installed.id, true), /Requires Penguin 0.3.0 or newer/);
});

test("plugin installation rejects symbolic links instead of copying outside files", async () => {
  const { root, source, registry } = await fixture();
  const outside = path.join(root, "outside.txt");
  await writeFile(outside, "outside");
  await symlink(outside, path.join(source, "linked.txt"));
  await assert.rejects(registry.install(source), /cannot contain symbolic links/);
  assert.deepEqual(await registry.list(), []);
});
