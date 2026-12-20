// Curated catalog, GitHub/marketplace installer, Claude Code local import and
// hardened icon serving. Repositories are never fetched: clones go through an
// injected cloneImpl that copies local fixture folders.
import assert from "node:assert/strict";
import { once } from "node:events";
import { cp, link, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { findCatalogPlugin, PLUGIN_CATALOG_CATEGORIES, pluginCatalog } from "../../src/plugins/catalog.ts";
import {
  cloneGitRepo, discoverClaudeInstalledPlugins, inspectMarketplaceDirectory, inspectPluginSource, installClaudeInstalledPlugin,
  installPluginFromSource, isBlockedHost, parsePluginSource, validateGitRef, validateGitSha, validateGitUrl,
} from "../../src/plugins/installer.ts";
import { isPngIcon, isSafeSvgIcon, readPluginIcon } from "../../src/plugins/icon.ts";
import { pluginIconUrl, PluginRegistry } from "../../src/plugins/index.ts";
import { startDesktop } from "../../dist/desktop/server.mjs";

const PNG = Buffer.from("89504e470d0a1a0a0000000d4948445200000001000000010806000000", "hex");
const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"><rect width="1" height="1"/></svg>';

const roots = [];
test.after(() => Promise.all(roots.map((root) => rm(root, { recursive: true, force: true }))));

async function temp() {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "penguin-catalog-installer-")));
  roots.push(root);
  return root;
}

async function files(base, entries) {
  for (const [relative, content] of Object.entries(entries)) {
    const file = path.join(base, relative);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, typeof content === "string" || Buffer.isBuffer(content) ? content : JSON.stringify(content));
  }
}

const exists = (file) => lstat(file).then(() => true, () => false);

/** A Claude plugin folder named `name`, with a skill and (optionally) extra files. */
function claudePlugin(name, extra = {}) {
  return {
    ".claude-plugin/plugin.json": { name, version: "1.0.0", description: `The ${name} plugin.` },
    [`skills/${name}/SKILL.md`]: `---\nname: ${name}\ndescription: ${name} skill.\n---\nDo ${name}.`,
    ...extra,
  };
}

/** An EGM-style repository: the root is both the plugin and a single-entry marketplace. */
async function egmRepo(root) {
  const repo = path.join(root, "egm-repo");
  await files(repo, {
    ".claude-plugin/plugin.json": { name: "egm", displayName: "Elephant-Goldfish Model", version: "0.4.0", icon: "./assets/icon.svg",
      agents: ["./agents/goldfish.md"] },
    ".claude-plugin/marketplace.json": { name: "egm", owner: { name: "Google LLC" }, plugins: [{ name: "egm", source: "./" }] },
    "assets/icon.svg": SVG,
    "agents/goldfish.md": "---\ndescription: Fresh-eyes reviewer\ntools: [Read]\ncolor: orange\n---\nReview with fresh eyes.",
    "skills/egm/SKILL.md": "---\nname: egm\ndescription: Run the elephant-goldfish loop.\n---\nRun it on $ARGUMENTS.",
    ".git/HEAD": "ref: refs/heads/main\n",
    ".git/config": "[core]\n",
  });
  return repo;
}

/** A cloneImpl that copies fixture folders by URL and records each request. */
function fakeClone(repos, calls = []) {
  const cloneImpl = async (request) => {
    calls.push(request);
    const source = repos[request.url];
    if (!source) throw new Error(`unexpected clone ${request.url}`);
    await cp(source, request.destination, { recursive: true, verbatimSymlinks: true });
    return { commit: request.sha ? request.sha.padEnd(40, "0") : "0123456789abcdef0123456789abcdef01234567" };
  };
  return { cloneImpl, calls };
}

async function status(promise) {
  try { await promise; } catch (error) { return { status: error.status, message: error.message }; }
  assert.fail("expected a rejection");
}

test("the curated catalog lists EGM and Anthropic plugins and tracks not-installed, installed and enabled", async () => {
  const root = await temp();
  const catalog = pluginCatalog([]);
  assert.deepEqual(catalog.categories.map(({ id }) => id), ["development", "review", "security", "design", "productivity"]);
  assert.equal(PLUGIN_CATALOG_CATEGORIES.length, 5);
  const egm = catalog.entries.find(({ id }) => id === "egm");
  assert.equal(egm.name, "Elephant-Goldfish Model");
  assert.deepEqual(egm.provider, { name: "Google LLC", type: "official" });
  assert.equal(egm.featured, true);
  assert.equal(egm.logoUrl, "/plugin-logos/egm.svg");
  assert.deepEqual(egm.install, { kind: "github", repo: "google/elephant-goldfish-model", pluginName: "egm" });
  assert.equal(egm.license, "Apache-2.0");
  assert.equal(egm.homepage, "https://egm.dev");
  assert.deepEqual(egm.highlights, ["10 specialized reviewers", "9 EGM skills", "Fresh-eyes Goldfish isolation"]);
  assert.equal(egm.installationStatus, "not-installed");
  const official = {
    "commit-commands": ["productivity", "git-commit"], "code-review": ["review", "code-review"], "pr-review-toolkit": ["review", "pr-review"],
    "feature-dev": ["development", "feature-dev"], "security-guidance": ["security", "security"],
    "claude-security": ["security", "claude-security"], "code-simplifier": ["review", "code-simplifier"],
    "claude-md-management": ["productivity", "claude-md"], "claude-code-setup": ["productivity", "code-setup"],
    hookify: ["productivity", "hookify"], "mcp-server-dev": ["development", "mcp-dev"],
    "frontend-design": ["design", "frontend-design"], playground: ["design", "playground"],
    "ralph-loop": ["development", "ralph-loop"], "code-modernization": ["development", "modernize"],
    "plugin-dev": ["development", "plugin-dev"], "skill-creator": ["development", "skill-creator"],
    "math-olympiad": ["productivity", "math-olympiad"],
  };
  for (const name of ["remotion", "hyperframes"]) {
    const entry = catalog.entries.find(item => item.id === "openai-" + name);
    assert.equal(entry.format, "openai");
    assert.equal(entry.license, name === "hyperframes" ? "Apache-2.0" : "MIT");
    assert.deepEqual(entry.install, { kind: "github", repo: "openai/plugins", pluginName: name, path: "plugins/" + name });
  }
  assert.equal(catalog.entries.length, 26);
  assert.equal(new Set(catalog.entries.map(({ id }) => id)).size, catalog.entries.length);
  const superpowers = catalog.entries.find(({ id }) => id === "superpowers");
  assert.deepEqual(superpowers.provider, { name: "Obra", type: "community" });
  assert.equal(superpowers.featured, true);
  assert.equal(superpowers.logoUrl, "/plugin-logos/superpowers.svg");
  assert.deepEqual(superpowers.install, { kind: "github", repo: "obra/superpowers", pluginName: "superpowers" });
  const serverSource = await readFile(path.resolve("src/desktop/server.ts"), "utf8");
  const buildSource = await readFile(path.resolve("build.js"), "utf8");
  const diskLogos = new Set((await readdir(path.resolve("src/desktop/plugin-logos"))).filter((name) => name.endsWith(".svg")));
  const catalogLogoFiles = new Set(catalog.entries.map((entry) => entry.logoUrl.slice("/plugin-logos/".length)));
  catalogLogoFiles.add("claude-plugin.svg");
  assert.deepEqual([...diskLogos].sort(), [...catalogLogoFiles].sort(), "plugin-logos/ SVGs match catalog + claude-plugin.svg 1:1");
  for (const entry of catalog.entries) {
    assert.match(entry.logoUrl, /^\/plugin-logos\/[a-z0-9-]+\.svg$/);
    const fileName = entry.logoUrl.slice("/plugin-logos/".length);
    const svg = await readFile(path.resolve("src/desktop/plugin-logos", fileName));
    assert.equal(isSafeSvgIcon(svg), true, `plugin catalog logo ${fileName}`);
    assert.ok(serverSource.includes(`["${entry.logoUrl}", ["plugin-logos/${fileName}", "image/svg+xml"]]`), `${entry.logoUrl} in server assets`);
    assert.ok(buildSource.includes(`"src/desktop/plugin-logos/${fileName}"`), `${fileName} in build.js`);
  }
  for (const [id, [category, logo]] of Object.entries(official)) {
    const entry = catalog.entries.find((item) => item.id === id);
    assert.equal(entry.provider.name, "Anthropic", id);
    assert.equal(entry.category, category, id);
    assert.equal(entry.logoUrl, `/plugin-logos/${logo}.svg`, id);
    assert.deepEqual(entry.install, { kind: "github", repo: "anthropics/claude-plugins-official", pluginName: id, path: `plugins/${id}` });
  }
  assert.equal(findCatalogPlugin("egm").id, "egm");
  assert.equal(findCatalogPlugin("missing"), undefined);
  pluginCatalog([]).entries[0].install.repo = "tampered/repo";
  assert.equal(findCatalogPlugin("egm").install.repo, "google/elephant-goldfish-model", "catalog results are copies");

  const registry = new PluginRegistry(path.join(root, "home"));
  const { cloneImpl } = fakeClone({ "https://github.com/google/elephant-goldfish-model.git": await egmRepo(root) });
  await installPluginFromSource(registry, { catalogId: "egm" }, { cloneImpl });
  let entry = pluginCatalog(await registry.list()).entries.find(({ id }) => id === "egm");
  assert.deepEqual([entry.installationStatus, entry.installedVersion, entry.installedPluginId], ["installed", "0.4.0", "egm"]);
  const plugin = (await registry.list()).find(({ id }) => id === "egm");
  await registry.setPermissions("egm", plugin.permissions);
  await registry.setEnabled("egm", true);
  entry = pluginCatalog(await registry.list()).entries.find(({ id }) => id === "egm");
  assert.equal(entry.installationStatus, "enabled");
});

test("plugin sources parse catalog IDs, GitHub shorthand, https URLs and local paths", () => {
  assert.deepEqual(parsePluginSource("egm"), { kind: "catalog", catalogId: "egm" });
  assert.deepEqual(parsePluginSource("google/elephant-goldfish-model"), { kind: "github", repo: "google/elephant-goldfish-model" });
  assert.deepEqual(parsePluginSource("acme/tools@release/v1.2"), { kind: "github", repo: "acme/tools", ref: "release/v1.2" });
  assert.deepEqual(parsePluginSource("egm@google/elephant-goldfish-model"),
    { kind: "github", repo: "google/elephant-goldfish-model", pluginName: "egm" });
  assert.deepEqual(parsePluginSource("lint@acme/tools.git@v2"), { kind: "github", repo: "acme/tools", ref: "v2", pluginName: "lint" });
  assert.deepEqual(parsePluginSource("https://github.com/acme/tools.git"), { kind: "github", repo: "acme/tools" });
  assert.deepEqual(parsePluginSource("https://gitlab.com/acme/tools.git"), { kind: "git", url: "https://gitlab.com/acme/tools.git" });
  assert.deepEqual(parsePluginSource("/opt/plugins/./tools"), { kind: "local", path: "/opt/plugins/tools" });
  assert.equal(validateGitRef("v1.0.0"), "v1.0.0");
  assert.equal(validateGitSha("abcdef1"), "abcdef1");
  for (const ref of ["-x", "a..b", "a b", "/abs", "x/", "a//b", "main.lock", "x".repeat(129), "a@{1}"]) {
    assert.throws(() => validateGitRef(ref), /Git refs/, ref);
  }
  for (const sha of ["abc", "ABCDEF1", "g".repeat(7), "a".repeat(41)]) assert.throws(() => validateGitSha(sha), /Commit SHAs/, sha);
  for (const host of ["github.com", "8.8.8.8", "[2606:4700:4700::1111]"]) assert.equal(isBlockedHost(host), false, host);
});

test("Git URLs are https-only, credential-free and never point at local or private hosts", () => {
  const rejected = [
    "file:///etc/passwd", "ssh://git@github.com/acme/tools.git", "http://github.com/acme/tools.git", "git://github.com/acme/tools.git",
    "ext::sh -c touch% /tmp/pwned", "https::ext", "https://user:pass@github.com/acme/tools.git", "https://token@github.com/acme/tools.git",
    "-uhack", "--upload-pack=touch /tmp/x", "https://localhost/acme/tools.git", "https://LOCALHOST./x", "https://printer.local/x",
    "https://intranet/x", "https://127.0.0.1/acme/tools.git", "https://2130706433/x", "https://0x7f.0.0.1/x", "https://10.0.0.1/x",
    "https://172.16.4.2/x", "https://172.31.255.255/x", "https://192.168.1.10/x", "https://169.254.169.254/latest/meta-data",
    "https://100.64.0.1/x", "https://0.0.0.0/x", "https://[::1]/x", "https://[::]/x", "https://[fc00::1]/x", "https://[fd12:3456::1]/x",
    "https://[fe80::1]/x", "https://[::ffff:127.0.0.1]/x", "https://[::ffff:a9fe:a9fe]/x", "https://github.com/acme/tools.git?x=1",
    "https://github.com/acme/tools.git#main", "https://github.com/a\nb", "git@github.com:acme/tools.git", "https:github.com/acme/tools",
  ];
  for (const source of rejected) {
    assert.throws(() => parsePluginSource(source), (error) => error.status === 400, source);
  }
  for (const url of ["https://127.0.0.1/x", "https://[::1]/x", "file:///x", "https://u:p@example.com/x"]) {
    assert.throws(() => validateGitUrl(url), (error) => error.status === 400, url);
  }
  assert.equal(validateGitUrl("https://GitHub.com/acme/tools.git"), "https://github.com/acme/tools.git");
  assert.throws(() => parsePluginSource("not-in-catalog"), (error) => error.status === 404);
  assert.throws(() => parsePluginSource("relative/../path/x"), (error) => error.status === 400);
});

test("cloneGitRepo validates before cloning, passes refs, and always removes failed or timed-out checkouts", async () => {
  const root = await temp();
  const tempRoot = path.join(root, "clones");
  await mkdir(tempRoot);
  let called = false;
  await assert.rejects(cloneGitRepo("file:///etc", { tempRoot, cloneImpl: async () => { called = true; } }), /https/);
  await assert.rejects(cloneGitRepo("https://github.com/a/b.git", { ref: "--upload-pack=x", tempRoot, cloneImpl: async () => { called = true; } }));
  assert.equal(called, false);

  const failure = await status(cloneGitRepo("https://github.com/a/b.git", { tempRoot,
    cloneImpl: async ({ destination }) => { await mkdir(destination); throw new Error("network down"); } }));
  assert.equal(failure.status, undefined);
  assert.deepEqual(await readdir(tempRoot), [], "a failed clone leaves nothing behind");

  const timedOut = await status(cloneGitRepo("https://github.com/a/b.git", { tempRoot, timeoutMs: 30,
    cloneImpl: ({ signal }) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("aborted")))) }));
  assert.equal(timedOut.status, 504);
  assert.deepEqual(await readdir(tempRoot), []);

  const controller = new AbortController();
  const cancelled = cloneGitRepo("https://github.com/a/b.git", { tempRoot, signal: controller.signal,
    cloneImpl: ({ signal }) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("aborted")))) });
  controller.abort();
  assert.match((await status(cancelled)).message, /cancelled/);
  assert.deepEqual(await readdir(tempRoot), []);

  const requests = [];
  const cloned = await cloneGitRepo("https://github.com/a/b.git", { tempRoot, ref: "v1", sha: "abcdef1",
    cloneImpl: async (request) => { requests.push(request); await mkdir(request.destination); } });
  assert.deepEqual(requests.map(({ url, ref, sha }) => ({ url, ref, sha })), [{ url: "https://github.com/a/b.git", ref: "v1", sha: "abcdef1" }]);
  assert.ok(await exists(cloned.directory));
  await cloned.cleanup();
  assert.deepEqual(await readdir(tempRoot), []);

  await assert.rejects(cloneGitRepo("https://github.com/a/b.git", { tempRoot, sha: "abcdef1",
    cloneImpl: async ({ destination }) => { await mkdir(destination); return { commit: "1".repeat(40) }; } }), /pinned commit/);
  assert.deepEqual(await readdir(tempRoot), []);
});

test("an EGM-style single-plugin marketplace installs from GitHub with its origin and without .git", async () => {
  const root = await temp();
  const repo = await egmRepo(root);
  const marketplace = await inspectMarketplaceDirectory(repo);
  assert.equal(marketplace.name, "egm");
  assert.equal(marketplace.owner, "Google LLC");
  assert.deepEqual(marketplace.plugins.map(({ name, source, directory }) => ({ name, source, directory })),
    [{ name: "egm", source: { kind: "local", path: "." }, directory: repo }]);

  const tempRoot = path.join(root, "clones");
  await mkdir(tempRoot);
  const { cloneImpl, calls } = fakeClone({ "https://github.com/google/elephant-goldfish-model.git": repo });
  const inspection = await inspectPluginSource("google/elephant-goldfish-model", { cloneImpl, tempRoot });
  assert.equal(inspection.kind, "marketplace");
  assert.deepEqual(inspection.plugins.map(({ name, installable, skillCount, agentCount, hasIcon }) =>
    ({ name, installable, skillCount, agentCount, hasIcon })), [{ name: "egm", installable: true, skillCount: 1, agentCount: 1, hasIcon: true }]);

  const registry = new PluginRegistry(path.join(root, "home"));
  const installed = await installPluginFromSource(registry, { source: "google/elephant-goldfish-model" }, { cloneImpl, tempRoot });
  assert.equal(installed.id, "egm");
  assert.equal(installed.enabled, false);
  assert.deepEqual(installed.grantedPermissions, []);
  assert.deepEqual(installed.installOrigin, { kind: "github", source: "google/elephant-goldfish-model", repo: "google/elephant-goldfish-model",
    commit: "0123456789abcdef0123456789abcdef01234567", marketplace: "egm", pluginName: "egm" });
  assert.equal(await exists(path.join(installed.pluginRoot, ".git")), false, "repository metadata is not installed");
  assert.ok(await exists(path.join(installed.pluginRoot, "assets", "icon.svg")));
  assert.deepEqual(calls.map(({ url }) => url), Array(2).fill("https://github.com/google/elephant-goldfish-model.git"));
  assert.deepEqual(await readdir(tempRoot), [], "temporary clones are removed");
  const stored = JSON.parse(await readFile(path.join(root, "home", "plugins", "registry.json"), "utf8"));
  assert.equal(stored.plugins[0].installOrigin.repo, "google/elephant-goldfish-model");
  // Reinstalling the same plugin conflicts and still cleans up.
  assert.equal((await status(installPluginFromSource(registry, { catalogId: "egm" }, { cloneImpl, tempRoot }))).status, 409);
  assert.deepEqual(await readdir(tempRoot), []);
});

test("multi-plugin marketplaces need a plugin name and resolve local, github, url and git-subdir entries", async () => {
  const root = await temp();
  const market = path.join(root, "market");
  await files(market, {
    ".claude-plugin/marketplace.json": { name: "acme-market", owner: "Acme", metadata: { pluginRoot: "./plugins" }, plugins: [
      { name: "alpha", source: "./plugins/alpha", description: "Alpha plugin" },
      { name: "beta", source: "beta", category: "review" },
      { name: "remote-gh", source: { source: "github", repo: "acme/remote-gh", ref: "v1" } },
      { name: "remote-url", source: { source: "url", url: "https://git.example.com/acme/remote-url.git", sha: "abcdef1" } },
      { name: "remote-sub", source: { source: "git-subdir", url: "https://github.com/acme/mono.git", path: "tools/sub" } },
      { name: "npm-thing", source: { source: "npm", package: "@acme/thing" } },
      { name: "alpha", source: "./plugins/alpha" },
    ] },
    ...Object.fromEntries(Object.entries(claudePlugin("alpha")).map(([key, value]) => [`plugins/alpha/${key}`, value])),
    ...Object.fromEntries(Object.entries(claudePlugin("beta")).map(([key, value]) => [`plugins/beta/${key}`, value])),
  });
  const remoteGh = path.join(root, "remote-gh");
  const remoteUrl = path.join(root, "remote-url");
  const mono = path.join(root, "mono");
  await files(remoteGh, claudePlugin("remote-gh"));
  await files(remoteUrl, claudePlugin("remote-url"));
  await files(path.join(mono, "tools", "sub"), claudePlugin("remote-sub"));
  await files(mono, { "README.md": "monorepo" });
  const { cloneImpl, calls } = fakeClone({
    "https://github.com/acme/remote-gh.git": remoteGh, "https://git.example.com/acme/remote-url.git": remoteUrl,
    "https://github.com/acme/mono.git": mono,
  });

  const inspection = await inspectPluginSource(market, { cloneImpl });
  assert.equal(inspection.kind, "marketplace");
  assert.deepEqual(inspection.marketplace, { name: "acme-market", owner: "Acme", pluginCount: 6 });
  assert.deepEqual(inspection.plugins.map(({ name, source, remote, installable }) => [name, source, remote, installable]), [
    ["alpha", "local", false, true], ["beta", "local", false, true], ["remote-gh", "github", true, true],
    ["remote-url", "git", true, true], ["remote-sub", "github", true, true], ["npm-thing", "unsupported", false, false],
  ]);
  assert.equal(inspection.plugins[0].description, "Alpha plugin");
  assert.equal(calls.length, 0, "inspection does not fetch remote entries");
  assert.deepEqual((await inspectMarketplaceDirectory(market)).ignored, ["alpha (duplicate)"]);

  const registry = new PluginRegistry(path.join(root, "home"));
  const ambiguous = await status(installPluginFromSource(registry, { source: market }, { cloneImpl }));
  assert.equal(ambiguous.status, 400);
  assert.match(ambiguous.message, /choose one: alpha, beta, remote-gh, remote-url, remote-sub, npm-thing/);
  assert.equal((await status(installPluginFromSource(registry, { source: market, pluginName: "missing" }, { cloneImpl }))).status, 404);
  assert.equal((await status(installPluginFromSource(registry, { source: market, pluginName: "npm-thing" }, { cloneImpl }))).status, 400);

  const beta = await installPluginFromSource(registry, { source: market, pluginName: "beta" }, { cloneImpl });
  assert.deepEqual(beta.installOrigin, { kind: "local", source: market, marketplace: "acme-market", pluginName: "beta", path: "plugins/beta" });
  const gh = await installPluginFromSource(registry, { source: market, pluginName: "remote-gh" }, { cloneImpl });
  assert.deepEqual(gh.installOrigin, { kind: "github", source: market, marketplace: "acme-market", repo: "acme/remote-gh", ref: "v1",
    commit: "0123456789abcdef0123456789abcdef01234567", pluginName: "remote-gh" });
  const url = await installPluginFromSource(registry, { source: market, pluginName: "remote-url" }, { cloneImpl });
  assert.equal(url.installOrigin.url, "https://git.example.com/acme/remote-url.git");
  assert.equal(url.installOrigin.sha, "abcdef1");
  const subdir = await installPluginFromSource(registry, { source: market, pluginName: "remote-sub" }, { cloneImpl });
  assert.equal(subdir.id, "remote-sub");
  assert.deepEqual([subdir.installOrigin.repo, subdir.installOrigin.path], ["acme/mono", "tools/sub"]);
  assert.deepEqual(calls.map(({ url: cloned, ref, sha }) => [cloned, ref, sha]), [
    ["https://github.com/acme/remote-gh.git", "v1", undefined],
    ["https://git.example.com/acme/remote-url.git", undefined, "abcdef1"],
    ["https://github.com/acme/mono.git", undefined, undefined],
  ]);
});

test("marketplace paths cannot escape, follow symbolic links or chain remote sources", async () => {
  const root = await temp();
  const outside = path.join(root, "outside");
  await files(outside, claudePlugin("outside"));
  const market = path.join(root, "market");
  await files(market, {
    ".claude-plugin/marketplace.json": { name: "tricky", plugins: [
      { name: "escape", source: "../outside" },
      { name: "deep-escape", source: "./plugins/../../outside" },
      { name: "absolute", source: outside },
      { name: "linked", source: "./linked" },
      { name: "via-link", source: "./link-dir/skills" },
      { name: "bad-repo", source: { source: "url", url: "https://169.254.169.254/repo.git" } },
      { name: "bad-ref", source: { source: "github", repo: "acme/x", ref: "--upload-pack=x" } },
      { name: "chained", source: { source: "github", repo: "acme/chain" } },
    ] },
  });
  await symlink(outside, path.join(market, "linked"));
  await symlink(outside, path.join(market, "link-dir"));
  const chain = path.join(root, "chain");
  await files(chain, { ".claude-plugin/marketplace.json": { name: "chain", plugins: [
    { name: "chained", source: { source: "github", repo: "acme/final" } }] } });
  const { cloneImpl, calls } = fakeClone({ "https://github.com/acme/chain.git": chain });
  const marketplace = await inspectMarketplaceDirectory(market);
  const errors = Object.fromEntries(marketplace.plugins.map(({ name, error }) => [name, error]));
  for (const name of ["escape", "deep-escape", "absolute"]) assert.match(errors[name], /inside the repository/, name);
  for (const name of ["linked", "via-link"]) assert.match(errors[name], /symbolic links/, name);
  assert.match(errors["bad-repo"], /public host/);
  assert.match(errors["bad-ref"], /Git refs/);
  const registry = new PluginRegistry(path.join(root, "home"));
  for (const name of ["escape", "deep-escape", "absolute", "linked", "via-link", "bad-repo", "bad-ref"]) {
    assert.equal((await status(installPluginFromSource(registry, { source: market, pluginName: name }, { cloneImpl }))).status, 400, name);
  }
  const chained = await status(installPluginFromSource(registry, { source: market, pluginName: "chained" }, { cloneImpl }));
  assert.match(chained.message, /one level deep/);
  assert.deepEqual(calls.map(({ url }) => url), ["https://github.com/acme/chain.git"]);
  assert.deepEqual(await registry.list(), []);

  // A symlinked or oversized marketplace file is refused outright.
  const linkedFile = path.join(root, "linked-file");
  await mkdir(path.join(linkedFile, ".claude-plugin"), { recursive: true });
  await symlink(path.join(market, ".claude-plugin", "marketplace.json"), path.join(linkedFile, ".claude-plugin", "marketplace.json"));
  await assert.rejects(inspectMarketplaceDirectory(linkedFile), /regular file/);
  const big = path.join(root, "big");
  await files(big, { ".agents/plugins/marketplace.json": JSON.stringify({ plugins: [], pad: "x".repeat(300 * 1024) }) });
  await assert.rejects(inspectMarketplaceDirectory(big), /256 KiB/);
});

test("installs skip a top-level .git folder, still refuse symbolic links and persist a validated origin", async () => {
  const root = await temp();
  const home = path.join(root, "home");
  const registry = new PluginRegistry(home);
  const source = path.join(root, "plugin");
  await files(source, { ...claudePlugin("tidy"), ".git/HEAD": "ref: refs/heads/main\n", "docs/.git/keep": "nested repos are content" });
  await symlink("/etc/passwd", path.join(source, ".git", "evil-link"));
  const installed = await registry.install(source, { kind: "local", source });
  assert.equal(await exists(path.join(installed.pluginRoot, ".git")), false);
  assert.ok(await exists(path.join(installed.pluginRoot, "docs", ".git", "keep")), "only the top-level .git is skipped");
  assert.deepEqual((await registry.list())[0].installOrigin, { kind: "local", source });

  const linked = path.join(root, "linked");
  await files(linked, { ...claudePlugin("linked"), ".git/HEAD": "x" });
  await symlink("/etc/passwd", path.join(linked, "passwd"));
  await assert.rejects(registry.install(linked), /symbolic links/);
  await assert.rejects(registry.install(path.join(root, "plugin2-missing")), /no longer exists/);
  await assert.rejects(new PluginRegistry(path.join(root, "home2")).install(source, { kind: "evil" }), /install origin/);
  await assert.rejects(new PluginRegistry(path.join(root, "home3")).install(source, { kind: "local", ref: "a\nb" }), /install origin ref/);

  const store = path.join(home, "plugins", "registry.json");
  const parsed = JSON.parse(await readFile(store, "utf8"));
  parsed.plugins[0].installOrigin = { kind: "local", source: 42 };
  await writeFile(store, JSON.stringify(parsed));
  await assert.rejects(registry.list(), /Invalid plugin registry entry/);

  assert.equal(pluginIconUrl("egm", "assets/icon.svg"), "/api/plugins/icon?id=egm&path=assets%2Ficon.svg");
  for (const [id, icon] of [["egm", undefined], ["egm", "../icon.png"], ["egm", "/icon.png"], ["egm", "icon.gif"], ["egm", "a//b.png"],
    ["EGM", "icon.png"], ["egm", "a\\b.png"]]) {
    assert.equal(pluginIconUrl(id, icon), undefined, `${id} ${icon}`);
  }
});

test("Claude Code installed plugins are discovered from v1 and v2 indexes and imported with their origin", async () => {
  const root = await temp();
  const claudeHome = path.join(root, "claude");
  const cache = path.join(claudeHome, "plugins", "cache");
  await files(path.join(cache, "official", "review", "1.0.0"), claudePlugin("review", {
    ".claude-plugin/plugin.json": { name: "review", version: "1.0.0", icon: "./icon.png", description: "Reviews code." },
    "icon.png": PNG, "agents/checker.md": "Check things.", "hooks/hooks.json": { hooks: { Stop: [{ hooks: [{ type: "command", command: "true" }] }] } },
  }));
  await files(path.join(cache, "local", "notes"), claudePlugin("notes"));
  await files(path.join(cache, "broken"), { ".claude-plugin/plugin.json": "{nope" });
  await files(path.join(root, "elsewhere"), claudePlugin("linked"));
  await symlink(path.join(root, "elsewhere"), path.join(cache, "linked"));
  const v2 = { version: 2, plugins: {
    "review@official": [{ scope: "user", installPath: path.join(cache, "official", "review", "1.0.0"), version: "1.0.0" },
      { scope: "project", installPath: path.join(cache, "official", "review", "1.0.0"), projectPath: "/x" }],
    "notes@local": [{ scope: "local", installPath: path.join(cache, "local", "notes") }],
    "missing@official": [{ scope: "user", installPath: path.join(cache, "missing") }],
    "broken@official": [{ scope: "user", installPath: path.join(cache, "broken") }],
    "linked@official": [{ scope: "user", installPath: path.join(cache, "linked") }],
    "relative@official": [{ scope: "user", installPath: "relative/path" }],
  } };
  await files(claudeHome, { "plugins/installed_plugins.json": v2 });
  const found = await discoverClaudeInstalledPlugins({ claudeHome });
  assert.deepEqual(found.map(({ key }) => key), ["review@official", "notes@local"]);
  const review = found[0];
  assert.deepEqual({ ...review, installPath: undefined }, { key: "review@official", id: "review", name: "review", version: "1.0.0",
    description: "Reviews code.", scope: "user", marketplace: "official", installPath: undefined, hasIcon: true, iconPath: "icon.png",
    skillCount: 1, agentCount: 1, hookCount: 1, mcpCount: 0, alreadyInstalled: false });
  assert.equal(found[1].hasIcon, false);

  // v1: the plugin map at the top level; the env override selects the Claude home.
  const v1Home = path.join(root, "claude-v1");
  await files(v1Home, { "plugins/installed_plugins.json": { "notes@local": [{ installPath: path.join(cache, "local", "notes") }] } });
  assert.deepEqual((await discoverClaudeInstalledPlugins({ env: { PENGUIN_CLAUDE_HOME: v1Home } })).map(({ key, id }) => [key, id]),
    [["notes@local", "notes"]]);
  assert.deepEqual(await discoverClaudeInstalledPlugins({ claudeHome: path.join(root, "none") }), []);

  const registry = new PluginRegistry(path.join(root, "home"));
  const imported = await installClaudeInstalledPlugin(registry, "review@official", { claudeHome });
  assert.deepEqual(imported.installOrigin, { kind: "claude-import", source: review.installPath, claudeKey: "review@official",
    pluginName: "review", marketplace: "official" });
  assert.equal(imported.enabled, false);
  const after = await discoverClaudeInstalledPlugins({ claudeHome, installed: await registry.list() });
  assert.equal(after.find(({ key }) => key === "review@official").alreadyInstalled, true);
  assert.equal((await status(installClaudeInstalledPlugin(registry, "linked@official", { claudeHome }))).status, 404);
});

test("icon content validation accepts real PNG and plain SVG and rejects scriptable or mislabeled files", async () => {
  assert.equal(isPngIcon(PNG), true);
  assert.equal(isPngIcon(Buffer.from("not a png at all")), false);
  assert.equal(isPngIcon(Buffer.from("<svg></svg>")), false);
  for (const svg of [SVG, `﻿<?xml version="1.0"?>\n<!-- logo -->\n${SVG}`, "<SVG viewBox='0 0 1 1'></SVG>"]) {
    assert.equal(isSafeSvgIcon(Buffer.from(svg)), true, svg);
  }
  for (const svg of [
    '<svg><script>alert(1)</script></svg>', '<svg onload="alert(1)"></svg>', "<svg><a href='javascript:alert(1)'>x</a></svg>",
    "<svg><foreignObject><div/></foreignObject></svg>", "<html><svg></svg></html>", "<svg/onload=alert(1)>",
    '<!DOCTYPE svg [<!ENTITY x "y">]><svg/>', "<svg><animate onbegin = 'x'/></svg>", "<svg><a href='JaVaScRiPt :x'/></svg>",
  ]) assert.equal(isSafeSvgIcon(Buffer.from(svg)), false, svg);
  assert.equal(isSafeSvgIcon(Buffer.from([0x3c, 0x73, 0x76, 0x67, 0x20, 0xff, 0xfe, 0x3e])), false, "invalid UTF-8");

  const root = await temp();
  await files(root, { "ok.svg": SVG, "fake.png": "<svg/>", "big.svg": `<svg>${" ".repeat(300 * 1024)}</svg>`, "x/real.png": PNG });
  await symlink(path.join(root, "ok.svg"), path.join(root, "link.svg"));
  assert.equal((await readPluginIcon(root, "ok.svg")).contentType, "image/svg+xml");
  assert.equal((await readPluginIcon(root, "x/real.png")).contentType, "image/png");
  for (const relative of ["fake.png", "big.svg", "link.svg", "../ok.svg", "missing.svg", "ok.txt"]) {
    assert.equal(await readPluginIcon(root, relative), undefined, relative);
  }
});

test("desktop plugin catalog, marketplace, Claude import and icon APIs", { timeout: 30_000 }, async (t) => {
  const root = await temp();
  const previous = { PENGUIN_HOME: process.env.PENGUIN_HOME, HOME: process.env.HOME, CODEX_HOME: process.env.CODEX_HOME };
  process.env.PENGUIN_HOME = path.join(root, "state");
  process.env.HOME = path.join(root, "user");
  delete process.env.CODEX_HOME;
  const workspace = path.join(root, "project");
  await Promise.all([mkdir(workspace), mkdir(process.env.PENGUIN_HOME), mkdir(process.env.HOME)]);

  const egm = await egmRepo(root);
  const market = path.join(root, "market");
  await files(market, {
    ".claude-plugin/marketplace.json": { name: "acme", plugins: [{ name: "alpha", source: "./alpha" }, { name: "bad-icons", source: "./bad" }] },
    ...Object.fromEntries(Object.entries(claudePlugin("alpha")).map(([key, value]) => [`alpha/${key}`, value])),
    "bad/.claude-plugin/plugin.json": { name: "bad-icons", icon: "./icon.png" },
    "bad/icon.png": "<svg onload=alert(1)>",
    "bad/skills/xss/SKILL.md": "---\nname: xss\ndescription: x\n---\nx",
    "bad/skills/xss/assets/icon.svg": '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>',
  });
  const local = path.join(root, "local-plugin");
  await files(local, claudePlugin("legacy"));
  const claudeHome = path.join(root, "claude");
  const cached = path.join(claudeHome, "plugins", "cache", "official", "review");
  await files(cached, claudePlugin("review", { ".claude-plugin/plugin.json": { name: "review", icon: "./icon.svg" }, "icon.svg": SVG }));
  await files(claudeHome, { "plugins/installed_plugins.json": { version: 2, plugins: { "review@official": [{ scope: "user", installPath: cached }] } } });
  const { cloneImpl, calls } = fakeClone({ "https://github.com/google/elephant-goldfish-model.git": egm });

  const { url, server } = await startDesktop({ cwd: workspace, pluginInstaller: { cloneImpl, claudeHome } });
  t.after(async () => {
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const { origin, hash } = new URL(url);
  const headers = { "X-Penguin-Token": hash.slice(1), Origin: origin, "Content-Type": "application/json" };
  const send = (route, method = "GET", data) => fetch(origin + route, { method, headers, body: data === undefined ? undefined : JSON.stringify(data) });
  const body = async (route, method, data) => (await send(route, method, data)).json();

  const logo = await fetch(origin + "/plugin-logos/egm.svg");
  assert.equal(logo.status, 200);
  assert.equal(logo.headers.get("content-type"), "image/svg+xml");
  assert.match(await logo.text(), /Copyright 2026 Google LLC\. SPDX-License-Identifier: Apache-2\.0/);
  for (const name of ["git-commit", "code-review", "pr-review", "feature-dev", "security", "frontend-design", "plugin-dev", "claude-plugin"]) {
    const response = await fetch(origin + `/plugin-logos/${name}.svg`);
    assert.equal(response.status, 200, name);
    assert.ok(isSafeSvgIcon(Buffer.from(await response.arrayBuffer())), name);
  }

  const catalog = await body("/api/plugins/catalog");
  assert.equal(catalog.version, 1);
  assert.equal(catalog.categories.length, 5);
  assert.equal(catalog.entries.find(({ id }) => id === "egm").installationStatus, "not-installed");
  assert.equal((await fetch(origin + "/api/plugins/catalog")).status, 401, "the catalog needs the desktop token");

  const inspected = await body("/api/plugins/marketplace/inspect", "POST", { source: market });
  assert.equal(inspected.kind, "marketplace");
  assert.deepEqual(inspected.plugins.map(({ name }) => name), ["alpha", "bad-icons"]);
  const egmInspection = await body("/api/plugins/marketplace/inspect", "POST", { source: "egm" });
  assert.deepEqual([egmInspection.kind, egmInspection.marketplace.name, egmInspection.plugins[0].name], ["marketplace", "egm", "egm"]);
  for (const source of ["file:///etc", "https://127.0.0.1/x.git", "ext::sh -c id", "-x"]) {
    const response = await send("/api/plugins/marketplace/inspect", "POST", { source });
    assert.equal(response.status, 400, source);
  }
  assert.equal((await send("/api/plugins/marketplace/inspect", "POST", { source: "unknown-plugin" })).status, 404);

  const ambiguous = await send("/api/plugins/install", "POST", { source: market });
  assert.equal(ambiguous.status, 400);
  assert.match((await ambiguous.json()).error ?? "", /alpha, bad-icons/);
  assert.equal((await send("/api/plugins/install", "POST", { source: market, pluginName: "alpha" })).status, 201);
  assert.equal((await send("/api/plugins/install", "POST", { source: market, pluginName: "bad-icons" })).status, 201);
  assert.equal((await send("/api/plugins/install", "POST", { path: local, source: market })).status, 400, "one install form at a time");
  const legacy = await send("/api/plugins/install", "POST", { path: local });
  assert.equal(legacy.status, 201);
  assert.deepEqual((await legacy.json()).plugin.installOrigin, { kind: "local", source: local });
  const fromCatalog = await send("/api/plugins/install", "POST", { catalogId: "egm" });
  assert.equal(fromCatalog.status, 201);
  const egmPlugin = (await fromCatalog.json()).plugin;
  assert.equal(egmPlugin.installOrigin.catalogId, "egm");
  assert.equal(egmPlugin.iconUrl, "/api/plugins/icon?id=egm&path=assets%2Ficon.svg");
  assert.ok(calls.length >= 2);
  assert.equal((await send("/api/plugins/install", "POST", { catalogId: "egm" })).status, 409);
  assert.equal((await send("/api/plugins/install", "POST", { catalogId: "nope" })).status, 404);
  assert.equal((await send("/api/plugins/install", "POST", { source: "acme/x", ref: "--upload-pack=x" })).status, 400);

  const claudeLocal = await body("/api/plugins/claude-local");
  assert.equal(claudeLocal.version, 1);
  assert.deepEqual(claudeLocal.plugins.map(({ key, alreadyInstalled, iconUrl }) => [key, alreadyInstalled, iconUrl]),
    [["review@official", false, "/api/plugins/claude-local/icon?key=review%40official"]]);
  const claudeIcon = await send(claudeLocal.plugins[0].iconUrl);
  assert.equal(claudeIcon.status, 200);
  assert.equal(claudeIcon.headers.get("content-type"), "image/svg+xml");
  assert.equal(claudeIcon.headers.get("x-content-type-options"), "nosniff");
  assert.match(claudeIcon.headers.get("content-security-policy"), /default-src 'none'.*sandbox/);
  assert.equal((await send("/api/plugins/claude-local/icon?key=missing%40x")).status, 404);
  const imported = await send("/api/plugins/install", "POST", { claudeLocalKey: "review@official" });
  assert.equal(imported.status, 201);
  assert.equal((await imported.json()).plugin.installOrigin.kind, "claude-import");
  assert.equal((await body("/api/plugins/claude-local")).plugins[0].alreadyInstalled, true);
  assert.equal((await send("/api/plugins/install", "POST", { claudeLocalKey: "gone@x" })).status, 404);

  // Grant and enable EGM: icons appear on plugins, bootstrap agents, skills and slash commands.
  const permissions = egmPlugin.permissions;
  assert.equal((await send("/api/plugins/egm/permissions", "PUT", { granted: permissions })).status, 200);
  assert.equal((await send("/api/plugins/egm", "PATCH", { enabled: true })).status, 200);
  assert.equal((await body("/api/plugins/catalog")).entries.find(({ id }) => id === "egm").installationStatus, "enabled");
  const iconUrl = "/api/plugins/icon?id=egm&path=assets%2Ficon.svg";
  assert.equal((await body("/api/plugins")).find(({ id }) => id === "egm").iconUrl, iconUrl);
  const boot = await body("/api/bootstrap");
  assert.equal(boot.plugins.find(({ id }) => id === "egm").iconUrl, iconUrl);
  const goldfish = boot.agents.find(({ name }) => name === "egm:goldfish");
  assert.deepEqual([goldfish.pluginId, goldfish.color, goldfish.iconUrl], ["egm", "orange", iconUrl]);
  assert.ok(boot.agents.some(({ name }) => name === "explore"), "built-in agents are unchanged");
  const skill = (await body("/api/skills")).skills.find(({ id }) => id === "egm:egm");
  assert.equal(skill.iconUrl, iconUrl);
  const command = (await body("/api/commands")).commands.find(({ name }) => name === "egm");
  assert.equal(command.iconUrl, iconUrl);
  const icon = await send(iconUrl);
  assert.equal(icon.status, 200);
  assert.equal(icon.headers.get("content-type"), "image/svg+xml");
  assert.equal(icon.headers.get("x-content-type-options"), "nosniff");
  assert.match(icon.headers.get("content-security-policy"), /sandbox/);

  // Declared icons whose content is not a PNG or a safe SVG are never served.
  const bad = (await body("/api/plugins")).find(({ id }) => id === "bad-icons");
  assert.equal(bad.iconPath, "icon.png");
  assert.equal((await send(bad.iconUrl)).status, 404, "a mislabeled PNG");
  assert.equal((await send("/api/plugins/icon?id=bad-icons&path=skills%2Fxss%2Fassets%2Ficon.svg")).status, 404, "an SVG with handlers");
  assert.equal((await send("/api/plugins/icon?id=egm&path=..%2F..%2Fregistry.json")).status, 404);
});

test("desktop plugin icons reject traversal, undeclared, link and hostile files; marketplace inspection tracks installs and rejects invalid names", { timeout: 30_000 }, async (t) => {
  const root = await temp();
  const state = path.join(root, "state");
  const previous = { PENGUIN_HOME: process.env.PENGUIN_HOME, HOME: process.env.HOME, CODEX_HOME: process.env.CODEX_HOME };
  process.env.PENGUIN_HOME = state;
  process.env.HOME = path.join(root, "user");
  delete process.env.CODEX_HOME;
  const workspace = path.join(root, "project");
  await Promise.all([mkdir(workspace), mkdir(state), mkdir(process.env.HOME)]);

  const good = path.join(root, "good-icons");
  await files(good, {
    ".claude-plugin/plugin.json": { name: "good-icons", icon: "./assets/icon.svg" },
    "assets/icon.svg": SVG,
    "assets/extra.svg": SVG,
    "assets/decoy.png": PNG,
  });
  const forged = path.join(root, "forged-png");
  await files(forged, {
    ".claude-plugin/plugin.json": { name: "forged-png", icon: "./assets/icon.png" },
    "assets/icon.png": Buffer.from("89504e470d0a1a0a", "hex"),
  });
  const fakeMagic = path.join(root, "fake-magic");
  await files(fakeMagic, {
    ".claude-plugin/plugin.json": { name: "fake-magic", icon: "./assets/icon.png" },
    "assets/icon.png": "89504e470d0a1a0a",
  });
  const scriptSvg = path.join(root, "script-svg");
  await files(scriptSvg, {
    ".claude-plugin/plugin.json": { name: "script-svg", icon: "./assets/icon.svg" },
    "assets/icon.svg": '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
  });
  const entitySvg = path.join(root, "entity-svg");
  await files(entitySvg, {
    ".claude-plugin/plugin.json": { name: "entity-svg", icon: "./assets/icon.svg" },
    "assets/icon.svg": '<!DOCTYPE svg [<!ENTITY x "y">]><svg xmlns="http://www.w3.org/2000/svg"></svg>',
  });
  const linked = path.join(root, "linked-icon");
  await files(linked, {
    ".claude-plugin/plugin.json": { name: "linked-icon", icon: "./assets/icon.svg" },
    "assets/icon.svg": SVG,
  });
  const outside = path.join(root, "outside.svg");
  await writeFile(outside, SVG);
  const market = path.join(root, "market");
  await files(market, {
    ".claude-plugin/marketplace.json": { name: "security-market", plugins: [
      { name: "alpha", source: "./plugins/alpha" },
      { name: "beta", source: "./plugins/beta" },
    ] },
    ...Object.fromEntries(Object.entries(claudePlugin("alpha")).map(([key, value]) => [`plugins/alpha/${key}`, value])),
    ...Object.fromEntries(Object.entries(claudePlugin("beta")).map(([key, value]) => [`plugins/beta/${key}`, value])),
  });

  const { url, server } = await startDesktop({ cwd: workspace });
  t.after(async () => {
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const { origin, hash } = new URL(url);
  const headers = { "X-Penguin-Token": hash.slice(1), Origin: origin, "Content-Type": "application/json" };
  const send = (route, method = "GET", data) => fetch(origin + route, { method, headers,
    body: data === undefined ? undefined : JSON.stringify(data) });
  const body = async (route, method = "GET", data) => (await send(route, method, data)).json();

  for (const source of [good, forged, fakeMagic, scriptSvg, entitySvg, linked]) {
    const response = await send("/api/plugins/install", "POST", { path: source });
    assert.equal(response.status, 201, source);
  }
  const summary = async (id) => (await body(`/api/plugins/${id}`)).plugin;

  const goodPlugin = await summary("good-icons");
  assert.equal(goodPlugin.iconUrl, "/api/plugins/icon?id=good-icons&path=assets%2Ficon.svg");
  assert.equal((await send(goodPlugin.iconUrl)).status, 200);
  for (const route of [
    "/api/plugins/icon?id=good-icons&path=..%2Foutside.svg",
    "/api/plugins/icon?id=good-icons&path=assets%2F..%2F..%2Foutside.svg",
    "/api/plugins/icon?id=good-icons&path=assets%2Fextra.svg",
    "/api/plugins/icon?id=good-icons&path=assets%2Fdecoy.png",
  ]) assert.equal((await send(route)).status, 404, route);

  for (const [id, file] of [["forged-png", "assets%2Ficon.png"], ["fake-magic", "assets%2Ficon.png"],
    ["script-svg", "assets%2Ficon.svg"], ["entity-svg", "assets%2Ficon.svg"]]) {
    const plugin = await summary(id);
    assert.equal(plugin.iconUrl, `/api/plugins/icon?id=${id}&path=${file}`);
    assert.equal((await send(plugin.iconUrl)).status, 404, id);
  }
  const linkedPlugin = await summary("linked-icon");
  const installedIcon = path.join(state, "plugins", "linked-icon", "assets", "icon.svg");
  await rm(installedIcon);
  await symlink(outside, installedIcon);
  assert.equal((await send(linkedPlugin.iconUrl)).status, 404, "a symlinked icon is refused");

  const initialInspection = await body("/api/plugins/marketplace/inspect", "POST", { source: market });
  assert.equal(initialInspection.kind, "marketplace");
  assert.deepEqual(initialInspection.plugins.map(({ name, alreadyInstalled }) => [name, alreadyInstalled]),
    [["alpha", false], ["beta", false]]);
  assert.equal((await send("/api/plugins/install", "POST", { source: market, pluginName: "alpha" })).status, 201);
  const updatedInspection = await body("/api/plugins/marketplace/inspect", "POST", { source: market });
  assert.deepEqual(updatedInspection.plugins.map(({ name, alreadyInstalled }) => [name, alreadyInstalled]),
    [["alpha", true], ["beta", false]]);
  for (const pluginName of ["../alpha", "bad name", ".hidden", "-alpha", "x".repeat(101)]) {
    const response = await send("/api/plugins/install", "POST", { source: market, pluginName });
    assert.equal(response.status, 400, pluginName);
    const failure = await response.json();
    assert.match(failure.error, /Plugin names|pluginName/);
  }
  const nonString = await send("/api/plugins/install", "POST", { source: market, pluginName: 42 });
  assert.equal(nonString.status, 400);
  assert.ok(!(await body("/api/plugins")).some(({ id }) => id === "beta" || id === "hidden" || id === "bad"));
});

test("audit hardening: IPv6 blocking, SVG safety, discovery symlink/hardlink checks, abort signal and single-plugin lookup", async () => {
  const root = await temp();
  for (const host of ["[fec0::1]", "[2002:7f00:1::1]", "[2001:0::1]", "[0100::1]", "[::ffff:0:7f00:1]", "[::ffff:0:127.0.0.1]", "[64:ff9b:1::1]"]) {
    assert.equal(isBlockedHost(host), true, `blocked IPv6: ${host}`);
  }
  assert.equal(isBlockedHost("[2606:4700:4700::1111]"), false);

  const unsafeSvgs = [
    '<svg xmlns="http://www.w3.org/2000/svg"><svg:script>alert(1)</svg:script></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg"><x:foreignObject/></svg>',
    '<?xml-stylesheet href="https://evil.example/a.css"?><svg xmlns="http://www.w3.org/2000/svg"/>',
    '<svg xmlns="http://www.w3.org/2000/svg"><image href="https://evil.example/p.png"/></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"><a xlink:href="&#106;avascript:alert(1)"></a></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg"><image src="data:image/svg+xml;base64,PHN2Zz4="/></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg"><a href="vbscript:msgbox(1)"></a></svg>',
  ];
  for (const markup of unsafeSvgs) {
    assert.equal(isSafeSvgIcon(Buffer.from(markup, "utf8")), false, markup);
  }
  assert.equal(isSafeSvgIcon(Buffer.from(SVG, "utf8")), true);
  const logosDir = path.resolve("src/desktop/plugin-logos");
  for (const name of await readdir(logosDir)) {
    if (!name.endsWith(".svg")) continue;
    assert.equal(isSafeSvgIcon(await readFile(path.join(logosDir, name))), true, `bundled logo ${name}`);
  }

  // Symlinked ~/.claude/plugins directory and hardlinked installed_plugins.json are ignored.
  const pluginDir = path.join(root, "alpha");
  await files(pluginDir, claudePlugin("alpha"));
  const symlinkClaude = path.join(root, "claude-symlink");
  const realPlugins = path.join(root, "real-plugins");
  await files(realPlugins, { "installed_plugins.json": { version: 2, plugins: { "alpha@mkt": [{ installPath: pluginDir }] } } });
  await mkdir(symlinkClaude, { recursive: true });
  await symlink(realPlugins, path.join(symlinkClaude, "plugins"));
  assert.deepEqual(await discoverClaudeInstalledPlugins({ claudeHome: symlinkClaude }), []);

  const hardlinkClaude = path.join(root, "claude-hardlink");
  await mkdir(path.join(hardlinkClaude, "plugins"), { recursive: true });
  await link(path.join(realPlugins, "installed_plugins.json"), path.join(hardlinkClaude, "plugins", "installed_plugins.json"));
  assert.deepEqual(await discoverClaudeInstalledPlugins({ claudeHome: hardlinkClaude }), []);

  // Aborted signal aborts inspectPluginSource cleanly before returning marketplace results.
  const market = path.join(root, "market-abort");
  await files(market, {
    ".claude-plugin/marketplace.json": { name: "m", plugins: [{ name: "alpha", source: "./plugins/alpha" }] },
    ...Object.fromEntries(Object.entries(claudePlugin("alpha")).map(([key, value]) => [`plugins/alpha/${key}`, value])),
  });
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(inspectPluginSource(market, { signal: controller.signal }), /cancelled/i);

  // PluginRegistry.get(id) looks up a single plugin and rejects unknown/invalid IDs.
  const registry = new PluginRegistry(path.join(root, "state-single"));
  await registry.install(pluginDir);
  assert.equal((await registry.get("alpha"))?.id, "alpha");
  assert.equal(await registry.get("missing"), undefined);
  assert.equal(await registry.get("../escape"), undefined);
});
