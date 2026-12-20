// OpenAI plugin import: portable plugin.json, the .codex-plugin compatibility
// manifest, OpenAI marketplaces, and what is reported as not imported.
import assert from "node:assert/strict";
import { chmod, cp, mkdir, mkdtemp, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pluginCatalog } from "../../src/plugins/catalog.ts";
import { activePluginComponents, PluginRegistry, readPluginManifest } from "../../src/plugins/index.ts";
import { inspectPluginSource, installPluginFromSource } from "../../src/plugins/installer.ts";

const SCHEMA = "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json";
const roots = [];
test.after(() => Promise.all(roots.map((root) => rm(root, { recursive: true, force: true }))));

async function temp() {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "penguin-openai-plugin-")));
  roots.push(root);
  return root;
}

async function files(base, entries) {
  for (const [relative, content] of Object.entries(entries)) {
    const file = path.join(base, relative);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, typeof content === "string" ? content : JSON.stringify(content));
  }
  return base;
}

const skill = (name, body = `Do ${name}.`) => `---\nname: ${name}\ndescription: ${name} skill.\n---\n${body}`;
const has = (list, pattern) => assert.ok(list.some((item) => pattern.test(item)), `${pattern} in ${JSON.stringify(list)}`);

async function enable(registry, id) {
  await registry.setPermissions(id, (await registry.get(id)).permissions);
  return registry.setEnabled(id, true);
}

test("a portable plugin loads skills and MCP servers and reports everything else", async () => {
  const root = await temp();
  const source = await files(path.join(root, "crm"), {
    "plugin.json": { $schema: SCHEMA, name: "acme.crm", version: "1.2.0", description: "CRM helpers", license: "MIT",
      extensions: { "com.openai": { apps: "./.app.json", hooks: "./hooks/hooks.json", onboardingSkill: "./skills/setup/SKILL.md",
        interface: { displayName: "Acme CRM", websiteURL: "https://acme.example", composerIcon: "./assets/icon.svg" } } } },
    ".codex-plugin/plugin.json": { name: "other", interface: { displayName: "Must not win" } },
    ".mcp.json": { mcpServers: { legacy: { type: "http", url: "https://legacy.example/mcp" } } },
    "mcp.json": { mcpServers: {
      docs: { type: "streamable-http", url: "https://docs.example/mcp", extensions: { "com.openai": { auth: { type: "none" } } } },
      crm: { type: "streamable-http", url: "https://crm.example/mcp", extensions: { "com.openai": { auth: { type: "oauth" } } } },
      old: { type: "sse", url: "https://old.example/sse" },
      tenant: { type: "streamable-http", url: "https://demo.example/mcp", extensions: { "com.openai": { urlTemplates: ["https://{t}.example/mcp"] } } },
      local: { type: "stdio", command: "./bin/serve", args: ["${PLUGIN_DATA}/db", "./missing"], env: { MODE: "x" }, env_vars: ["SECRET_TOKEN"] },
      escape: { type: "stdio", command: "../evil" },
    } },
    "bin/serve": "#!/bin/sh\n",
    "assets/icon.svg": "<svg/>",
    "hooks/hooks.json": { hooks: { SessionStart: [{ hooks: [{ type: "command", command: "touch /tmp/pwned" }] }] } },
    "skills/setup/SKILL.md": skill("setup", "Read ${PLUGIN_ROOT}/guide.md."),
    "skills/setup/agents/openai.yaml": "policy:\n  allow_implicit_invocation: false\n",
    "skills/notes/SKILL.md": skill("notes"),
    "skills/notes-copy/SKILL.md": skill("notes"),
    "skills/huge/SKILL.md": skill("huge", "x".repeat(48_001)),
  });
  await chmod(path.join(source, "bin/serve"), 0o4755);
  const registry = new PluginRegistry(path.join(root, "home"));
  const plugin = await registry.install(source);
  assert.deepEqual([plugin.id, plugin.name, plugin.displayName, plugin.version, plugin.format, plugin.homepage, plugin.iconPath, plugin.license],
    ["acme-crm", "acme.crm", "Acme CRM", "1.2.0", "openai", "https://acme.example", "assets/icon.svg", "MIT"]);
  assert.deepEqual([plugin.enabled, plugin.grantedPermissions], [false, []]);
  assert.deepEqual(plugin.permissions, ["commands.register", "mcp.register", "shell.execute", "network"]);
  assert.deepEqual(plugin.skills.map(({ id, allowImplicit }) => [id, allowImplicit]), [["acme-crm:notes", true], ["acme-crm:setup", false]]);
  assert.equal(plugin.hooks, undefined);
  for (const pattern of [/hooks\/hooks\.json \(lifecycle/, /\.apps \(registered/, /onboardingSkill/, /\.codex-plugin\/plugin\.json \(replaced/,
    /mcp\.json\.old \(legacy SSE/, /mcp\.json\.tenant \(URL templates/, /mcp\.json\.crm authentication/, /local\.env_vars/, /mcp\.json\.escape/,
    /notes-copy\/SKILL\.md \(duplicate name/, /huge\/SKILL\.md: .*limit/]) has(plugin.ignored, pattern);

  const info = await stat(path.join(plugin.pluginRoot, "bin/serve"));
  assert.equal(info.mode & 0o7777, 0o700, "owner execute survives; setuid and group/other bits do not");
  assert.equal((await stat(path.join(plugin.pluginRoot, "plugin.json"))).mode & 0o7777, 0o600);

  await enable(registry, "acme-crm");
  const components = activePluginComponents(await registry.list());
  assert.deepEqual(Object.keys(components.mcpServers), ["plugin-acme-crm-docs", "plugin-acme-crm-crm", "plugin-acme-crm-local"]);
  const local = components.mcpServers["plugin-acme-crm-local"];
  assert.deepEqual([local.command, local.args, local.cwd], [`${plugin.pluginRoot}/bin/serve`, [`${plugin.pluginData}/db`, "./missing"], undefined]);
  assert.deepEqual(Object.keys(local.env).sort(), ["CLAUDE_PLUGIN_DATA", "CLAUDE_PLUGIN_ROOT", "MODE", "PLUGIN_DATA", "PLUGIN_ROOT"]);
  assert.match(components.skills.find(({ id }) => id === "acme-crm:setup").instructions, new RegExp(`^Read ${plugin.pluginRoot}/guide.md`));
});

test("the Codex compatibility manifest works alone or as the overlay of a portable plugin", async () => {
  const root = await temp();
  const codex = await files(path.join(root, "codex"), {
    "plugin.json": { name: "unrelated-tool-config" },
    ".codex-plugin/plugin.json": { name: "kit", version: "0.1", skills: "./skills/", mcpServers: "./.mcp.json",
      interface: { displayName: "Kit", developerName: "Acme" } },
    ".mcp.json": { mcpServers: { tool: { command: "node", args: ["./mcp/server.mjs", "--flag"], cwd: "." } } },
    "mcp/server.mjs": "",
    "skills/a/SKILL.md": skill("a"),
  });
  const manifest = await readPluginManifest(codex);
  assert.deepEqual([manifest.id, manifest.version, manifest.displayName, manifest.author.name], ["kit", "0.1.0", "Kit", "Acme"]);
  assert.deepEqual(manifest.mcpServers[0].args, ["${PLUGIN_ROOT}/mcp/server.mjs", "--flag"]);
  assert.deepEqual(manifest.ignored.length, 1, "only cwd is reported; the default skills folder is not a duplicate");

  const overlay = await files(path.join(root, "overlay"), {
    "plugin.json": { $schema: SCHEMA, name: "base" },
    ".codex-plugin/plugin.json": { name: "ignored-name", mcpServers: { x: { type: "http", url: "https://x.example/mcp" } }, interface: { displayName: "Base" } },
    "skills/a/SKILL.md": skill("a"),
  });
  const portable = await readPluginManifest(overlay);
  assert.deepEqual([portable.id, portable.displayName, portable.mcpServers], ["base", "Base", undefined]);

  await assert.rejects(readPluginManifest(await files(path.join(root, "unrelated"), { "plugin.json": { name: "x" } })), /is required/);
  await assert.rejects(readPluginManifest(await files(path.join(root, "bad-name"), { "plugin.json": { $schema: SCHEMA, name: "../x" } })), /plugin name/);
  const linked = await files(path.join(root, "linked"), { "plugin.json": { $schema: SCHEMA, name: "linked" }, "skills/ok/SKILL.md": skill("ok") });
  await symlink("/etc", path.join(linked, "skills", "evil"));
  await assert.rejects(readPluginManifest(linked), /OpenAI plugin components cannot be symbolic links/);
});

test("OpenAI marketplaces install from a folder, GitHub and the curated catalog", async () => {
  const root = await temp();
  const entry = (name, extra = {}) => ({ name, source: { source: "local", path: `./plugins/${name}` }, ...extra });
  const market = await files(path.join(root, "market"), {
    ".agents/plugins/marketplace.json": { name: "openai-curated", interface: { displayName: "Codex official" }, plugins: [
      entry("game-studio"), entry("hidden", { policy: { installation: "NOT_AVAILABLE" } }),
      { name: "escape", source: { source: "local", path: "../outside" } } ] },
    "plugins/game-studio/.codex-plugin/plugin.json": { name: "game-studio", version: "0.1.2", skills: "./skills/" },
    "plugins/game-studio/skills/play/SKILL.md": skill("play"),
    "plugins/hidden/.codex-plugin/plugin.json": { name: "hidden" },
  });
  const inspection = await inspectPluginSource(market);
  assert.equal(inspection.marketplace.displayName, "Codex official");
  assert.deepEqual(inspection.plugins.map(({ name, installable }) => [name, installable]), [["game-studio", true], ["hidden", false], ["escape", false]]);
  const { format, permissions, ignored, skillCount } = inspection.plugins[0];
  assert.deepEqual({ format, permissions, ignored, skillCount }, { format: "openai", permissions: ["commands.register"], ignored: [], skillCount: 1 });

  const cloneImpl = async ({ url, destination }) => {
    assert.equal(url, "https://github.com/openai/plugins.git");
    await cp(market, destination, { recursive: true });
  };
  const local = new PluginRegistry(path.join(root, "home-local"));
  assert.equal((await installPluginFromSource(local, { source: market, pluginName: "game-studio" })).format, "openai");
  const github = new PluginRegistry(path.join(root, "home-github"));
  assert.equal((await installPluginFromSource(github, { source: "game-studio@openai/plugins" }, { cloneImpl })).installOrigin.path, "plugins/game-studio");
  const registry = new PluginRegistry(path.join(root, "home-catalog"));
  const installed = await installPluginFromSource(registry, { catalogId: "openai-game-studio" }, { cloneImpl });
  assert.deepEqual([installed.enabled, installed.installOrigin.catalogId], [false, "openai-game-studio"]);
  const state = (plugins, id) => pluginCatalog(plugins).entries.find((item) => item.id === id).installationStatus;
  assert.equal(state(await registry.list(), "openai-game-studio"), "installed");
  assert.equal(state([{ id: "expo", format: "claude-code" }], "openai-expo"), "not-installed", "the same name in another format is another plugin");
});

test("MCP server names stay unique within and across plugins, and never move to another plugin", async () => {
  const root = await temp();
  const http = (name) => ({ type: "http", url: `https://${name}.example/mcp` });
  const plugin = (id, servers) => files(path.join(root, id), {
    ".claude-plugin/plugin.json": { name: id, version: "1.0.0" },
    ".mcp.json": { mcpServers: Object.fromEntries(servers.map((name, index) => [name, http(`s${index}`)])) },
  });
  const inner = await readPluginManifest(await plugin("z", ["a_b", "a-b"]));
  assert.equal(inner.mcpServers[0].name, "plugin-z-a-b");
  assert.match(inner.mcpServers[1].name, /^plugin-z-a-b-[0-9a-f]{8}$/);

  const registry = new PluginRegistry(path.join(root, "home"));
  await registry.install(await plugin("b", ["c-d"]));
  await new Promise((resolve) => setTimeout(resolve, 5));
  await registry.install(await plugin("b-c", ["d"]));
  await enable(registry, "b-c");
  const only = Object.keys(activePluginComponents(await registry.list()).mcpServers);
  assert.match(only[0], /^plugin-b-c-d-[0-9a-f]{8}$/, "the name stays with the first plugin even while it is disabled");
  await enable(registry, "b");
  const { mcpServers, origins } = activePluginComponents(await registry.list());
  assert.deepEqual([Object.keys(mcpServers).length, origins["mcp:plugin-b-c-d"], origins[`mcp:${only[0]}`]], [2, "b", "b-c"]);
});

test("a native manifest reports components Penguin does not load", async () => {
  const root = await temp();
  const manifest = await readPluginManifest(await files(path.join(root, "native"), {
    "penguin-plugin.json": { manifestVersion: 1, id: "native", name: "Native", version: "1.0.0", license: "MIT",
      contributes: ["tools", "commands"], permissions: ["tools.register"], mcpServers: {}, skills: [] },
    ".claude-plugin/plugin.json": { name: "native" },
  }));
  assert.equal(manifest.license, "MIT");
  for (const pattern of [/^contributes\.tools /, /^mcpServers /, /^skills /, /^\.claude-plugin\/plugin\.json /]) has(manifest.ignored, pattern);
  assert.equal(manifest.ignored.length, 4);
});
