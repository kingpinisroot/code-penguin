import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { buildRepoMap, RepoMapCache, extractDefinitions, identifiersFromText, rankFiles } from "../../src/context/repomap.ts";
import { compileGlob, matchesAnyGlob } from "../../src/util/glob.ts";

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "penguin-repomap-"));
  const write = async (file, content) => {
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await fs.writeFile(path.join(root, file), content);
  };
  await write("src/core.ts", "export function coreEngine(input: string): number {\n  return input.length;\n}\nexport const SECRET_VALUE = \"sk-abcdefghijklmnop\";\n");
  await write("src/a.ts", "import { coreEngine } from './core.js';\nexport function alpha() { return coreEngine('a'); }\n");
  await write("src/b.ts", "import { coreEngine } from './core.js';\nexport class BetaService { run() { return coreEngine('b'); } }\n");
  await write("src/c.py", "from core import thing\n\ndef gamma_helper():\n    return 1\n");
  await write("node_modules/pkg/index.js", "export function leakedDependency() {}\n");
  await write("dist/out.js", "export function builtOutput() {}\n");
  await write(".env", "API_KEY=supersecret\n");
  await write("config/credentials.ts", "export const token = 'x';\n");
  await write("private/hidden.ts", "export function deniedFunction() {}\n");
  await write("ignored/gen.ts", "export function generatedThing() {}\n");
  await write(".gitignore", "ignored/\n");
  return root;
}

test("repo map ranks referenced definitions first and excludes unsafe paths", async (t) => {
  const root = await fixture();
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const map = await buildRepoMap({
    workspace: root, tokenBudget: 2048, cache: new RepoMapCache(),
    isPathDenied: (file) => file.includes(`${path.sep}private`),
  });
  assert.equal(map.files[0].path, "src/core.ts");
  const text = map.text;
  for (const forbidden of ["leakedDependency", "builtOutput", "supersecret", "credentials", "deniedFunction", "generatedThing", "sk-abcdefghijklmnop"]) {
    assert.equal(text.includes(forbidden), false, `${forbidden} must not appear`);
  }
  // Constant initializers are never rendered.
  assert.match(text, /export const SECRET_VALUE$/m);
  assert.match(text, /src\/c\.py:\n│ def gamma_helper\(\):/);
  assert.ok(map.tokens <= map.tokenBudget);
});

test("repo map is deterministic, cached and invalidated on change", async (t) => {
  const root = await fixture();
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const cache = new RepoMapCache();
  const first = await buildRepoMap({ workspace: root, cache });
  const second = await buildRepoMap({ workspace: root, cache });
  const fresh = await buildRepoMap({ workspace: root, cache: new RepoMapCache() });
  assert.equal(first.cached, false);
  assert.equal(second.cached, true);
  assert.equal(first.text, fresh.text);
  assert.equal(first.fingerprint, fresh.fingerprint);
  await fs.writeFile(path.join(root, "src/a.ts"), "export function alphaRenamed() { return 2; }\nexport function extraOne() {}\n");
  await fs.utimes(path.join(root, "src/a.ts"), new Date(), new Date(Date.now() + 5000));
  const changed = await buildRepoMap({ workspace: root, cache });
  assert.equal(changed.cached, false);
  assert.notEqual(changed.fingerprint, first.fingerprint);
  assert.match(changed.text, /alphaRenamed/);
  cache.invalidate(await fs.realpath(root), ["src/a.ts"]);
  assert.equal((await buildRepoMap({ workspace: root, cache })).cached, false);
});

test("repo map respects the token budget and focus personalization", async (t) => {
  const root = await fixture();
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const small = await buildRepoMap({ workspace: root, tokenBudget: 64, cache: new RepoMapCache() });
  assert.ok(small.tokens <= 64);
  assert.equal(small.truncated, true);
  const focused = await buildRepoMap({ workspace: root, focusPaths: ["src/c.py"], cache: new RepoMapCache() });
  assert.equal(focused.files[0].path, "src/c.py");
  const mentioned = await buildRepoMap({ workspace: root, mentionedIdentifiers: ["BetaService"], cache: new RepoMapCache() });
  assert.ok(mentioned.files.findIndex((file) => file.path === "src/b.ts") < mentioned.files.findIndex((file) => file.path === "src/a.ts"));
});

test("definition extraction, ranking and glob helpers", () => {
  assert.deepEqual(extractDefinitions("func (s *Server) Handle() {}\ntype Config struct {}\n", "go").map((d) => d.name), ["Handle", "Config"]);
  assert.deepEqual(extractDefinitions("pub fn run() {}\nstruct Inner;\n", "rs").map((d) => d.name), ["run", "Inner"]);
  const ranks = rankFiles(["a", "b"], new Map([["a", new Map([["b", 1]])]]), new Map());
  assert.ok(ranks.get("b") > ranks.get("a"));
  assert.deepEqual(identifiersFromText("fix runAgentLoop and the repo_map in RepoMapCache please"), ["runAgentLoop", "repo_map", "RepoMapCache"]);
  assert.equal(compileGlob("src/**/*.ts").test("src/a/b/c.ts"), true);
  assert.equal(compileGlob("src/**/*.ts").test("src/c.ts"), true);
  assert.equal(compileGlob("*.md").test("docs/a.md"), true);
  assert.equal(compileGlob("/docs/*.md").test("x/docs/a.md"), false);
  assert.equal(matchesAnyGlob("./test/{a,b}.mjs".replace("{a,b}", "b"), ["test/{a,b}.mjs"]), true);
  assert.equal(compileGlob("build/").test("build/x/y.js"), true);
});

test("--repo-map is a boolean flag that never swallows the prompt", async () => {
  const { parseArgs } = await import("../../src/cli.ts");
  const parsed = parseArgs(["run", "--repo-map", "fix the bug"]);
  assert.equal(parsed.flags["repo-map"], true);
  assert.deepEqual(parsed.args, ["fix the bug"]);
  assert.equal(parseArgs(["run", "--repo-map=2048", "x"]).flags["repo-map"], "2048");
  assert.equal(parseArgs(["run", "--no-repo-map", "x"]).flags["no-repo-map"], true);
});

test("a rewrite that keeps size and mtime is still noticed", async (t) => {
  const root = await fixture();
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const cache = new RepoMapCache();
  const file = path.join(root, "src/a.ts");
  const stamp = new Date("2026-01-01T00:00:00Z");
  await fs.writeFile(file, "export function beforeName() {}\n");
  await fs.utimes(file, stamp, stamp);
  assert.match((await buildRepoMap({ workspace: root, cache })).text, /beforeName/);
  await new Promise((resolve) => setTimeout(resolve, 20));
  await fs.writeFile(file, "export function after_Name() {}\n");
  await fs.utimes(file, stamp, stamp);
  const next = await buildRepoMap({ workspace: root, cache });
  assert.match(next.text, /after_Name/);
  assert.doesNotMatch(next.text, /beforeName/);
});

test("the file limit state is part of the cache key", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "penguin-repomap-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const cache = new RepoMapCache();
  await fs.writeFile(path.join(root, "a.ts"), "export function one() {}\n");
  assert.equal((await buildRepoMap({ workspace: root, cache, maxFiles: 1 })).truncated, false);
  await fs.writeFile(path.join(root, "b.ts"), "export function two() {}\n");
  assert.equal((await buildRepoMap({ workspace: root, cache, maxFiles: 1 })).truncated, true);
});

test("the cache is bounded, keeps recent workspaces, and invalidates one workspace through a symlink", async (t) => {
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "penguin-repomap-")));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const cache = new RepoMapCache();
  const roots = [];
  for (let index = 0; index < 6; index++) {
    const root = path.join(base, `w${index}`);
    await fs.mkdir(root);
    await fs.writeFile(path.join(root, "a.ts"), `export function name${index}() {}\n`);
    roots.push(root);
    await buildRepoMap({ workspace: root, cache });
  }
  assert.equal(cache.files.size, 4);
  assert.equal(cache.files.has(roots[0]), false);
  const link = path.join(base, "link");
  await fs.symlink(roots[5], link);
  cache.invalidate(link, [path.join(link, "a.ts")]);
  assert.equal(cache.files.get(roots[5]).size, 0);
  assert.equal((await buildRepoMap({ workspace: roots[5], cache })).cached, false);
  assert.equal((await buildRepoMap({ workspace: roots[4], cache })).cached, true);
  for (let index = 0; index < 20; index++) await buildRepoMap({ workspace: roots[5], cache, tokenBudget: 100 + index });
  assert.equal(cache.renders.size, 16);
});
