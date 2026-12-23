import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

// Outside Electron the `electron` package has no `app` or `safeStorage`, so this stub takes its place.
const stub = `data:text/javascript,${encodeURIComponent(`
  export const app = { getPath: () => process.env.PENGUIN_TEST_USER_DATA };
  export const safeStorage = { isEncryptionAvailable: () => false };
`)}`;
register(`data:text/javascript,${encodeURIComponent(`
  export const resolve = (specifier, context, next) => specifier === "electron"
    ? { url: ${JSON.stringify(stub)}, format: "module", shortCircuit: true } : next(specifier, context);
`)}`);
const { createPreferencesStore } = await import("../../src/electron/keyring.ts");

const project = (id) => ({ id, name: id, workspace: null, sources: [] });

async function openStore(t) {
  const root = await mkdtemp(join(tmpdir(), "penguin-keyring-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  process.env.PENGUIN_TEST_USER_DATA = join(root, "profile");
  const penguinHome = join(root, "home");
  await mkdir(penguinHome);
  const file = join(penguinHome, "projects.json");
  const store = await createPreferencesStore({ penguinHome });
  const warn = t.mock.method(console, "warn", () => {});
  const projects = () => {
    store.refreshProjectPrefs();
    const { projects: list, activeProjectId } = store.getPrefs();
    return { ids: list.map(({ id }) => id), activeProjectId };
  };
  await writeFile(file, JSON.stringify({ projects: [project("one"), project("two")], activeProjectId: "two" }));
  assert.deepEqual(projects(), { ids: ["one", "two"], activeProjectId: "two" });
  assert.equal(warn.mock.callCount(), 0);
  return { file, projects, warn };
}

const LAST_VALID = { ids: ["one", "two"], activeProjectId: "two" };

test("a changed projects.json replaces the project list", async (t) => {
  const { file, projects } = await openStore(t);
  await writeFile(file, JSON.stringify({ projects: [project("three")], activeProjectId: "three" }));
  assert.deepEqual(projects(), { ids: ["three"], activeProjectId: "three" });
});

test("a damaged projects.json keeps the last valid list and logs no content", async (t) => {
  const { file, projects, warn } = await openStore(t);
  for (const [index, content] of ["{bad", "null", "[]", "\"bad\""].entries()) {
    await writeFile(file, content);
    assert.deepEqual(projects(), LAST_VALID, content);
    assert.equal(warn.mock.callCount(), index + 1, content);
    assert.doesNotMatch(warn.mock.calls[index].arguments.join(" "), /bad/);
  }
});

test("a missing projects.json is silent, and other read errors are thrown", async (t) => {
  const { file, projects, warn } = await openStore(t);
  await rm(file);
  assert.deepEqual(projects(), LAST_VALID);
  await mkdir(file);
  assert.throws(projects, { code: "EISDIR" });
  assert.equal(warn.mock.callCount(), 0);
});
