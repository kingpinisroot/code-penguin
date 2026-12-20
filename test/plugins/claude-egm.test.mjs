// Claude Code plugin import modeled on an Elephant-Goldfish-style plugin:
// manifest metadata and icons, explicit agent paths, lazily loaded skills,
// hooks, MCP servers, sandbox read roots and helper isolation.
import assert from "node:assert/strict";
import { once } from "node:events";
import { link, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { startDesktop } from "../../dist/desktop/server.mjs";
import { activePluginComponents, PluginRegistry } from "../../src/plugins/index.ts";
import { expandClaudePluginVars, expandSkillArguments, parseSkillMarkdown } from "../../src/plugins/markdown.ts";
import { commandCatalog, parseSlashPrompt } from "../../src/desktop/chat.ts";
import { buildPromptLayers } from "../../src/runtime/prompt.ts";
import { loadSkill } from "../../src/tools/skills.ts";
import { HookManager } from "../../src/hooks/manager.ts";
import { createRuntimeSandbox, SandboxManager } from "../../src/sandbox/manager.ts";
import { linuxSandboxArgs } from "../../src/sandbox/linux.ts";
import { SubagentManager } from "../../src/subagents/manager.ts";

const PNG = Buffer.from("89504e470d0a1a0a0000000d4948445200000001000000010806000000", "hex");
const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"><rect width="1" height="1"/></svg>';

const roots = [];
test.after(() => Promise.all(roots.map((root) => rm(root, { recursive: true, force: true }))));

async function temp() {
  const root = await mkdtemp(path.join(os.tmpdir(), "penguin-claude-egm-"));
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

async function egmPlugin(root, extra = {}) {
  const source = path.join(root, "egm-source");
  const longBody = Array.from({ length: 360 }, (_, index) =>
    `Step ${index}: compare the elephant (long memory) and goldfish (fresh eyes) critiques.`).join("\n");
  await files(source, {
    ".claude-plugin/plugin.json": {
      name: "egm", displayName: "Elephant Goldfish Model", version: "0.3.1",
      description: "Design critique with a long-memory author and fresh-context reviewers.",
      author: { name: "Example Labs", email: "team@example.com", url: "https://example.com" },
      homepage: "https://example.com/egm", repository: { url: "https://github.com/example/egm" },
      license: "Apache-2.0", keywords: ["design", " critique ", "design", "review"],
      icon: "./.claude-plugin/icon.png",
      agents: ["./.claude-plugin/agents/design_critic.md", "./.claude-plugin/agents/synthesizer.md"],
    },
    ".claude-plugin/icon.png": PNG,
    ".claude-plugin/agents/design_critic.md": [
      "---", "description: Fresh-context design critic", "tools: [Read, Grep, Glob]", "color: blue", "omitClaudeMd: true", "---",
      "Read ${CLAUDE_PLUGIN_ROOT}/skills/egm/reference.md before critiquing.",
    ].join("\n"),
    ".claude-plugin/agents/synthesizer.md": [
      "---", "name: Synthesizer", "description: Merges critiques", "tools: Read, Write, Agent", "---",
      "Combine the critiques and store notes in ${CLAUDE_PLUGIN_DATA}.",
    ].join("\n"),
    "skills/egm/SKILL.md": [
      "---", "name: egm", "description: Run the full elephant-goldfish design loop.", "disable-model-invocation: true",
      "argument-hint: <design brief>", "---",
      "Design brief: $ARGUMENTS", "Reference: ${CLAUDE_PLUGIN_ROOT}/skills/egm/reference.md", longBody,
    ].join("\n"),
    "skills/egm/assets/icon.svg": SVG,
    "skills/egm/reference.md": "Critique rubric.\n",
    "skills/egm-draft/SKILL.md": "---\nname: egm-draft\ndescription: Draft a first design.\n---\nDraft a design for $ARGUMENTS.",
    ...extra,
  });
  return source;
}

async function enableAll(registry, id) {
  const plugin = (await registry.list()).find((item) => item.id === id);
  await registry.setPermissions(id, plugin.permissions);
  await registry.setEnabled(id, true);
  return registry.list();
}

test("markdown helpers parse Claude frontmatter and expand variables and arguments literally", () => {
  const parsed = parseSkillMarkdown("---\ntools:\n  - Read\n  - Grep\nmodel: sonnet\ncolor: red\nargument-hint: <file>\nomitClaudeMd: true\n---\nBody",
    "x", false);
  assert.deepEqual(parsed.tools, ["Read", "Grep"]);
  assert.equal(parsed.model, "sonnet");
  assert.equal(parsed.color, "red");
  assert.equal(parsed.argumentHint, "<file>");
  assert.equal(parsed.omitClaudeMd, true);
  assert.deepEqual(parseSkillMarkdown("---\ntools: [Read, Glob]\n---\nBody", "x", false).tools, ["Read", "Glob"]);
  assert.deepEqual(parseSkillMarkdown('---\ntools: "Read, Bash"\n---\nBody', "x", false).tools, ["Read", "Bash"]);
  assert.throws(() => parseSkillMarkdown(`---\nname: x\n---\n${"a".repeat(10_001)}`, "x"), /10,000/);
  // `$&` and `$1` in a substituted path are not treated as replacement patterns.
  assert.equal(expandClaudePluginVars("${CLAUDE_PLUGIN_ROOT}/a ${CLAUDE_PLUGIN_DATA}", { pluginRoot: "/p/$&$1", pluginData: "/d" }),
    "/p/$&$1/a /d");
  assert.equal(expandSkillArguments("Fix $ARGUMENTS in $1 then $2.", "auth bug"), "Fix auth bug in auth then bug.");
  assert.equal(expandSkillArguments("No placeholders.", "ignored"), "No placeholders.");
  assert.equal(expandSkillArguments("Keep $ARGUMENTS", ""), "Keep $ARGUMENTS");
  assert.equal(expandSkillArguments("Money $ARGUMENTS", "$& $1"), "Money $& $1");
});

test("an EGM-shaped Claude plugin installs with metadata, icons, namespaced agents and lazily loaded skills", async () => {
  const root = await temp();
  const home = path.join(root, "home");
  const registry = new PluginRegistry(home);
  const installed = await registry.install(await egmPlugin(root));
  const pluginRoot = path.join(home, "plugins", "egm");
  assert.equal(installed.format, "claude-code");
  assert.equal(installed.source, "claude-code");
  assert.equal(installed.name, "egm");
  assert.equal(installed.displayName, "Elephant Goldfish Model");
  assert.equal(installed.version, "0.3.1");
  assert.deepEqual(installed.author, { name: "Example Labs", email: "team@example.com", url: "https://example.com" });
  assert.equal(installed.homepage, "https://example.com/egm");
  assert.equal(installed.repository, "https://github.com/example/egm");
  assert.equal(installed.license, "Apache-2.0");
  assert.deepEqual(installed.keywords, ["design", "critique", "review"]);
  assert.equal(installed.iconPath, ".claude-plugin/icon.png");
  assert.deepEqual(installed.permissions, ["commands.register", "agents.register"]);
  assert.deepEqual(installed.contributes, ["commands", "agents"]);
  assert.equal(installed.pluginRoot, pluginRoot);
  assert.equal(installed.pluginData, path.join(home, "plugin-data", "egm"));
  assert.deepEqual(activePluginComponents(await registry.list()).skills, [], "nothing is active before grants");

  const plugins = await enableAll(registry, "egm");
  const components = activePluginComponents(plugins);
  assert.deepEqual(components.pluginRoots, [pluginRoot]);
  const egm = components.skills.find(({ id }) => id === "egm:egm");
  assert.ok(egm.instructions.length > 18_000, "the 18 KB skill is accepted under the 48,000 character plugin limit");
  assert.equal(egm.sourcePath, path.join(pluginRoot, "skills", "egm", "SKILL.md"));
  assert.equal(egm.allowImplicit, false);
  assert.equal(egm.iconPath, "skills/egm/assets/icon.svg");
  assert.equal(egm.argumentHint, "<design brief>");
  assert.equal(egm.pluginId, "egm");
  assert.ok(egm.instructions.includes(`${pluginRoot}/skills/egm/reference.md`));
  assert.ok(!egm.instructions.includes("${CLAUDE_PLUGIN_ROOT}"));
  const draft = components.skills.find(({ id }) => id === "egm:egm-draft");
  assert.equal(draft.allowImplicit, true);

  const critic = components.agents.find(({ name }) => name === "egm:design-critic");
  assert.deepEqual(critic.allowedTools, ["readFile", "grep", "glob"]);
  assert.equal(critic.permissionMode, "plan");
  assert.equal(critic.omitClaudeMd, true);
  assert.equal(critic.color, "blue");
  assert.equal(critic.canDelegate, undefined);
  assert.ok(critic.prompt.includes(`${pluginRoot}/skills/egm/reference.md`));
  const synthesizer = components.agents.find(({ name }) => name === "egm:synthesizer");
  assert.deepEqual(synthesizer.allowedTools, ["readFile", "writeFile", "task"]);
  assert.equal(synthesizer.permissionMode, undefined);
  assert.equal(synthesizer.canDelegate, true);
  assert.ok(synthesizer.prompt.includes(path.join(home, "plugin-data", "egm")));

  // Slash commands: the primary skill is also /egm; arguments fill $ARGUMENTS.
  const catalog = commandCatalog([], plugins);
  const primary = catalog.find(({ name }) => name === "egm");
  assert.equal(primary.skillId, "egm:egm");
  assert.equal(primary.iconPath, "skills/egm/assets/icon.svg");
  assert.equal(catalog.find(({ name }) => name === "egm:egm-draft").skillId, "egm:egm-draft");
  const slash = parseSlashPrompt("/egm a checkout page");
  assert.deepEqual(slash, { name: "egm", args: "a checkout page" });
  assert.ok(expandSkillArguments(egm.instructions, slash.args).startsWith("Design brief: a checkout page"));

  // The explicit-only skill stays out of the prompt unless invoked; the other lazy-loads.
  const layers = (selectedSkill) => buildPromptLayers({ request: "x", workspace: root, permission: "default", isolation: "",
    tools: ["loadSkill"], projectFiles: {}, userFiles: {}, skills: components.skills, selectedSkill }).task.skills.join("\n");
  const base = layers(undefined);
  assert.ok(!base.includes("Step 10:"));
  assert.ok(!base.includes("(egm:egm)"));
  assert.match(base, /Skill egm-draft \(egm:egm-draft\): Draft a first design\.+ Use loadSkill/);
  assert.ok(layers("egm:egm").includes("Step 10:"));
  assert.equal(loadSkill({ id: "egm:egm-draft" }, components.skills).instructions, "Draft a design for $ARGUMENTS.");
  assert.throws(() => loadSkill({ id: "egm:egm" }, components.skills), /Choose an available skill/);
});

test("Claude plugin component paths and icons must stay inside the plugin as regular files", async () => {
  const root = await temp();
  const registry = new PluginRegistry(path.join(root, "home"));
  const escape = await egmPlugin(root);
  await writeFile(path.join(escape, ".claude-plugin/plugin.json"), JSON.stringify({ name: "egm", agents: ["../outside.md"] }));
  await assert.rejects(registry.install(escape), /escapes the plugin directory/);

  const second = path.join(root, "second");
  await files(second, { ".claude-plugin/plugin.json": { name: "second", icon: "../icon.png" }, "commands/run_task.md": "Run it.",
    "assets/icon.svg": SVG, "big/icon.png": Buffer.alloc(300 * 1024) });
  const installed = await registry.install(second);
  assert.equal(installed.iconPath, "assets/icon.svg", "an escaping manifest icon falls back to a safe default");
  assert.deepEqual(installed.skills.map(({ id }) => id), ["second:run-task"]);

  const linked = path.join(root, "linked");
  await files(linked, { ".claude-plugin/plugin.json": { name: "linked" }, "agents/a.md": "Agent." });
  await link(path.join(linked, "agents/a.md"), path.join(linked, "agents/b.md"));
  await assert.rejects(new PluginRegistry(path.join(root, "home2")).install(linked), /singly linked/);

  const symlinked = path.join(root, "symlinked");
  await files(symlinked, { ".claude-plugin/plugin.json": { name: "symlinked" } });
  await symlink(path.join(escape, "skills"), path.join(symlinked, "skills"));
  await assert.rejects(new PluginRegistry(path.join(root, "home3")).install(symlinked), /symbolic links/);
});

test("Claude hooks translate events, matchers and timeouts, inject plugin env and honor Claude denials", async () => {
  const root = await temp();
  const home = path.join(root, "home");
  const workspace = path.join(root, "workspace");
  await mkdir(workspace);
  const node = JSON.stringify(process.execPath);
  const source = await egmPlugin(root, {
    "hooks/guard.mjs": [
      "let raw = ''; for await (const chunk of process.stdin) raw += chunk;",
      "const input = JSON.parse(raw);",
      "process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny',",
      "  permissionDecisionReason: JSON.stringify({ root: process.env.CLAUDE_PLUGIN_ROOT, data: process.env.CLAUDE_PLUGIN_DATA,",
      "    project: process.env.CLAUDE_PROJECT_DIR, tool: input.tool_name, event: input.hook_event_name, command: input.tool_input?.command }) } }));",
    ].join("\n"),
    "hooks/hooks.json": { hooks: {
      PreToolUse: [{ matcher: "Bash|Edit", hooks: [{ type: "command", command: `${node} "\${CLAUDE_PLUGIN_ROOT}/hooks/guard.mjs"`, timeout: 5 }] }],
      PostToolUse: [{ matcher: "Write", hooks: [
        { type: "command", command: "echo blocked >&2; exit 2", timeout: 600 },
        { type: "prompt", prompt: "Judge it" },
        { type: "command", command: "true", asyncRewake: true },
        { type: "command", command: "true", if: "Bash(git *)" },
      ] }],
      SessionStart: [{ matcher: "startup", hooks: [{ type: "command", command: "true" }] },
        { matcher: "resume", hooks: [{ type: "command", command: "true" }] }],
      UserPromptSubmit: [{ hooks: [{ type: "command", command: "true" }] }],
    } },
  });
  const registry = new PluginRegistry(home);
  const installed = await registry.install(source);
  assert.deepEqual(installed.permissions, ["commands.register", "agents.register", "hooks.register", "shell.execute"]);
  assert.deepEqual(installed.contributes, ["commands", "agents", "hooks"]);
  assert.deepEqual(installed.hooks.map(({ event, matcher, timeoutMs, claudeEvent }) => ({ event, matcher, timeoutMs, claudeEvent })), [
    { event: "pre_tool", matcher: "^(?:bash|Bash|editFile|applyPatch|Edit)$", timeoutMs: 5000, claudeEvent: "PreToolUse" },
    { event: "post_tool", matcher: "^(?:writeFile|Write)$", timeoutMs: 60_000, claudeEvent: "PostToolUse" },
    { event: "session_start", matcher: undefined, timeoutMs: 60_000, claudeEvent: "SessionStart" },
  ]);
  for (const label of ["hooks.PostToolUse[0].hooks[1] (type prompt)", "hooks.PostToolUse[0].hooks[2] (asyncRewake)",
    "hooks.PostToolUse[0].hooks[3] (if)", "hooks.SessionStart[1] (matcher resume)", "hooks.UserPromptSubmit"]) {
    assert.ok(installed.ignored.includes(label), `ignored: ${label}`);
  }
  assert.ok(installed.hooks[0].command.includes("${CLAUDE_PLUGIN_ROOT}"), "commands keep the variable for the shell");

  // Hooks need both grants.
  await registry.setPermissions("egm", ["commands.register", "agents.register", "hooks.register"]);
  await assert.rejects(registry.setEnabled("egm", true), /Grant every requested plugin permission/);
  assert.deepEqual(activePluginComponents(await registry.list()).hooks, []);
  const hooks = activePluginComponents(await enableAll(registry, "egm")).hooks;
  const pluginRoot = path.join(home, "plugins", "egm");
  assert.deepEqual(hooks[0].env, { CLAUDE_PLUGIN_ROOT: pluginRoot, CLAUDE_PLUGIN_DATA: path.join(home, "plugin-data", "egm") });

  const env = { PATH: process.env.PATH, KEEP: "1" };
  const manager = new HookManager({ sandbox: new SandboxManager("off", []), workspace, env });
  await manager.loadHooks(hooks);
  const denied = await manager.run("pre_tool", { toolName: "bash", args: { command: "rm -rf build" } });
  assert.equal(denied.allowed, false);
  assert.deepEqual(JSON.parse(denied.error), { root: pluginRoot, data: path.join(home, "plugin-data", "egm"), project: workspace,
    tool: "Bash", event: "PreToolUse", command: "rm -rf build" });
  assert.deepEqual(env, { PATH: process.env.PATH, KEEP: "1" }, "the shared hook environment is not mutated");
  assert.equal((await manager.run("pre_tool", { toolName: "readFile", args: { path: "a" } })).allowed, true);
  const blocked = await manager.run("post_tool", { toolName: "writeFile", args: { path: "a" }, result: "ok" });
  assert.deepEqual(blocked, { allowed: false, error: "Hook denied: blocked" });
});

test("Claude hook stdout decisions deny through continue:false and decision:block", async () => {
  const root = await temp();
  const manager = new HookManager({ sandbox: new SandboxManager("off", []), workspace: root });
  await manager.loadHooks([
    { event: "stop", command: `echo '{"continue":false,"stopReason":"Finish the checklist"}'` },
    { event: "compact", command: `echo '{"decision":"block","reason":"Not now"}'` },
    { event: "agent_end", command: `echo '{"suppressOutput":true}'` },
  ]);
  assert.deepEqual(await manager.run("stop", {}), { allowed: false, error: "Finish the checklist" });
  assert.deepEqual(await manager.run("compact", {}), { allowed: false, error: "Not now" });
  assert.equal((await manager.run("agent_end", { agent: "x" })).allowed, true);
});

test("Claude MCP servers are parsed, namespaced, expanded and gated by mcp.register plus transport permissions", async () => {
  const root = await temp();
  const home = path.join(root, "home");
  const source = path.join(root, "tools");
  await files(source, {
    ".claude-plugin/plugin.json": { name: "egm-tools", lspServers: {}, mcpServers: "./config/mcp.json" },
    ".mcp.json": { mcpServers: {
      design_server: { command: "node", args: ["${CLAUDE_PLUGIN_ROOT}/server.js", "--data", "${CLAUDE_PLUGIN_DATA}"],
        env: { CACHE: "${CLAUDE_PLUGIN_DATA}/cache" } },
      docs: { type: "http", url: "https://docs.example.com/mcp", headers: { "X-Client": "penguin" } },
      bad: { type: "sse", url: "file:///etc/passwd" },
    } },
    "config/mcp.json": { events: { type: "sse", url: "http://127.0.0.1:9000/sse" } },
    ".lsp.json": {},
    "server.js": "",
  });
  const registry = new PluginRegistry(home);
  const installed = await registry.install(source);
  assert.deepEqual(installed.permissions, ["mcp.register", "shell.execute", "network"]);
  assert.deepEqual(installed.contributes, ["mcp"]);
  assert.deepEqual(installed.mcpServers.map(({ name, transport }) => [name, transport]), [
    ["plugin-egm-tools-design-server", "stdio"], ["plugin-egm-tools-docs", "http"]]);
  const sse = "legacy SSE transport is not supported; the server needs a Streamable HTTP endpoint";
  for (const label of [`.mcp.json.bad (${sse})`, `config/mcp.json.events (${sse})`, "manifest.lspServers", ".lsp.json"]) assert.ok(installed.ignored.includes(label), label);

  await registry.setPermissions("egm-tools", ["mcp.register", "shell.execute"]);
  await assert.rejects(registry.setEnabled("egm-tools", true), /Grant every requested plugin permission/);
  assert.deepEqual(activePluginComponents(await registry.list()).mcpServers, {});
  const components = activePluginComponents(await enableAll(registry, "egm-tools"));
  const pluginRoot = path.join(home, "plugins", "egm-tools");
  const pluginData = path.join(home, "plugin-data", "egm-tools");
  assert.deepEqual(components.mcpServers["plugin-egm-tools-design-server"], {
    name: "plugin-egm-tools-design-server", transport: "stdio", command: "node",
    args: [`${pluginRoot}/server.js`, "--data", pluginData],
    env: { CACHE: `${pluginData}/cache`, CLAUDE_PLUGIN_ROOT: pluginRoot, CLAUDE_PLUGIN_DATA: pluginData },
  });
  assert.deepEqual(components.mcpServers["plugin-egm-tools-docs"], {
    name: "plugin-egm-tools-docs", transport: "http", url: "https://docs.example.com/mcp", headers: { "X-Client": "penguin" } });
  assert.equal(components.origins["mcp:plugin-egm-tools-docs"], "egm-tools");
});

test("active plugin directories are readable but never writable, and state files stay protected", async () => {
  const root = await temp();
  const home = path.join(root, "home");
  const workspace = path.join(root, "workspace");
  await mkdir(workspace);
  const registry = new PluginRegistry(home);
  await registry.install(await egmPlugin(root, { ".env": "SECRET=1", "notes/.ssh/id": "key" }));
  const components = activePluginComponents(await enableAll(registry, "egm"));
  const pluginRoot = path.join(home, "plugins", "egm");
  await mkdir(path.join(home, "sessions"), { recursive: true });
  await writeFile(path.join(home, "preferences.json"), "{}");
  const critic = path.join(pluginRoot, ".claude-plugin", "agents", "design_critic.md");

  const without = createRuntimeSandbox(undefined, workspace, home, false, "workspace-write");
  assert.throws(() => without.validateReadPath(critic), /protected/);

  // The state directory, the plugins folder and other paths are never accepted as plugin roots.
  const sandbox = createRuntimeSandbox(undefined, workspace, home, false, "workspace-write",
    [...components.pluginRoots, home, path.join(home, "plugins"), path.join(home, "sessions"), path.join(root, "elsewhere")]);
  sandbox.validateReadPath(critic);
  assert.equal(sandbox.isToolPathDenied(critic), false);
  assert.throws(() => sandbox.validateWritePath(critic), /read-only/);
  assert.throws(() => sandbox.validateWritePath(path.join(pluginRoot, "new.md")), /read-only/);
  for (const protectedPath of [path.join(home, "plugins", "registry.json"), path.join(home, "sessions"),
    path.join(home, "preferences.json"), path.join(home, "plugins"), home,
    path.join(pluginRoot, ".env"), path.join(pluginRoot, "notes", ".ssh", "id")]) {
    assert.throws(() => sandbox.validateReadPath(protectedPath), /protected/, protectedPath);
    assert.equal(sandbox.isPathDenied(protectedPath), true, protectedPath);
  }
  // Host mode still refuses plugin writes.
  const host = createRuntimeSandbox(undefined, workspace, home, false, "off", components.pluginRoots);
  assert.throws(() => host.validateWritePath(critic), /read-only/);
  assert.throws(() => host.validateReadPath(path.join(home, "plugins", "registry.json")), /protected/);

  // A symlinked plugin root is not accepted.
  await symlink(pluginRoot, path.join(home, "plugins", "alias"));
  const aliased = createRuntimeSandbox(undefined, workspace, home, false, "workspace-write", [path.join(home, "plugins", "alias")]);
  assert.throws(() => aliased.validateReadPath(critic), /protected/);

  if (process.platform === "linux" && process.arch === "x64") {
    const policyDenied = (absolute) => sandbox.isPathDenied(absolute);
    const args = await linuxSandboxArgs({ workspace, cwd: workspace, mode: "workspace-write", network: "blocked",
      pluginReadRoots: [pluginRoot, home, path.join(home, "plugins")], denied: policyDenied });
    const joined = args.join(" ");
    assert.ok(joined.includes(`--ro-bind ${pluginRoot} ${pluginRoot}`), "the plugin root is mounted read-only");
    assert.ok(!joined.includes(`--ro-bind ${home} `) && !joined.includes(`--ro-bind ${path.join(home, "plugins")} `));
    assert.ok(joined.includes(`--ro-bind /dev/null ${path.join(pluginRoot, ".env")}`), "denied names inside are masked");
    assert.ok(joined.includes(`--tmpfs ${path.join(pluginRoot, "notes", ".ssh")} --remount-ro`));
  }
});

test("plugin directories are visible read-only to sandboxed hooks", async (t) => {
  const root = await temp();
  const home = path.join(root, "home");
  const workspace = path.join(root, "workspace");
  await mkdir(workspace);
  const registry = new PluginRegistry(home);
  await registry.install(await egmPlugin(root, { "hooks/hooks.json": { hooks: { Stop: [{ hooks: [{ type: "command", command: [
    `printf '{"data":{"read":"%s","registry":"%s","write":"%s","project":"%s"}}'`,
    `"$(cat "$CLAUDE_PLUGIN_ROOT/skills/egm/reference.md")"`,
    `"$(test -e "$(dirname "$CLAUDE_PLUGIN_ROOT")/registry.json" && echo visible || echo hidden)"`,
    `"$(touch "$CLAUDE_PLUGIN_ROOT/x" 2>/dev/null && echo writable || echo readonly)"`,
    `"$CLAUDE_PROJECT_DIR"`,
  ].join(" ") }] }] } } }));
  const components = activePluginComponents(await enableAll(registry, "egm"));
  const sandbox = createRuntimeSandbox(undefined, workspace, home, false, "workspace-write", components.pluginRoots);
  const diagnostic = await sandbox.diagnose();
  if (diagnostic.status !== "available") return t.skip(`Bubblewrap unavailable: ${diagnostic.detail}`);
  const manager = new HookManager({ sandbox, workspace, env: { PATH: "/usr/bin:/bin" } });
  await manager.loadHooks(components.hooks);
  const result = await manager.run("stop", {});
  assert.equal(result.allowed, true, result.error);
  assert.deepEqual(result.transformedData, { read: "Critique rubric.", registry: "hidden", write: "readonly", project: "/workspace" });
  await assert.rejects(readFile(path.join(home, "plugins", "egm", "x")), /ENOENT/);
});

function scripted(requests, respond) {
  return { id: "scripted", async chat(request) { requests.push(request); return respond(request); } };
}

const systemOf = (request) => request.messages.find((message) => message.role === "system")?.content ?? "";
const helperName = (request) => /You are a Penguin helper agent named "([^"]+)"/.exec(systemOf(request))?.[1];

test("goldfish helpers run without project instructions and a delegating helper gets exactly one nested level", async (t) => {
  const workspace = await temp();
  await writeFile(path.join(workspace, "AGENTS.md"), "PROJECT-ONLY-INSTRUCTION");
  const critic = { name: "egm:design-critic", description: "critic", prompt: "Critique.", permissionMode: "plan",
    allowedTools: ["readFile", "grep", "glob"], omitClaudeMd: true };
  const synthesizer = { name: "egm:synthesizer", description: "synth", prompt: "Synthesize.",
    allowedTools: ["readFile", "writeFile", "task"], canDelegate: true };
  const manager = new SubagentManager();

  // Goldfish isolation and the plan permission mode.
  const isolatedRequests = [];
  const isolated = await manager.spawn(critic, "Review", { provider: scripted(isolatedRequests, () => ({ content: "ok", toolCalls: [] })),
    workspace, permissionMode: "bypass" });
  assert.equal(isolated.success, true);
  assert.ok(!systemOf(isolatedRequests[0]).includes("PROJECT-ONLY-INSTRUCTION"));
  assert.match(systemOf(isolatedRequests[0]), /Permission mode: plan/);
  assert.deepEqual(isolatedRequests[0].tools.map(({ name }) => name).sort(), ["glob", "grep", "readFile"]);
  const plainRequests = [];
  await manager.spawn({ ...critic, omitClaudeMd: false }, "Review", {
    provider: scripted(plainRequests, () => ({ content: "ok", toolCalls: [] })), workspace, permissionMode: "bypass" });
  assert.ok(systemOf(plainRequests[0]).includes("PROJECT-ONLY-INSTRUCTION"), "control: instructions load without omitClaudeMd");

  // Depth 2: the synthesizer delegates to the critic, which can delegate no further.
  const requests = [];
  let synthTurns = 0;
  const provider = scripted(requests, (request) => {
    if (helperName(request) === "egm:synthesizer" && synthTurns++ === 0) {
      return { content: "", toolCalls: [{ id: "nested", name: "task", args: { agent: "egm:design-critic", prompt: "Critique the draft" } }] };
    }
    return { content: helperName(request) === "egm:design-critic" ? "critique done" : "merged", toolCalls: [] };
  });
  const result = await manager.spawn(synthesizer, "Merge critiques", { provider, workspace, permissionMode: "bypass",
    subagents: [critic, synthesizer], subagentDepth: 0 });
  assert.equal(result.success, true, result.error);
  assert.equal(result.output, "merged");
  assert.ok(result.toolsUsed.includes("task"));
  const synthTools = requests.find((request) => helperName(request) === "egm:synthesizer").tools;
  const taskTool = synthTools.find(({ name }) => name === "task");
  assert.deepEqual(taskTool.inputSchema.properties.agent.enum, ["egm:design-critic"], "a helper cannot delegate to itself");
  const childRequest = requests.find((request) => helperName(request) === "egm:design-critic");
  assert.ok(childRequest, "the nested helper ran");
  assert.ok(!childRequest.tools.some(({ name }) => name === "task"), "the nested helper cannot delegate");

  // A delegating helper that is itself nested gets no task tool.
  const nestedRequests = [];
  await manager.spawn(synthesizer, "Merge", { provider: scripted(nestedRequests, () => ({ content: "done", toolCalls: [] })),
    workspace, permissionMode: "bypass", subagents: [critic, synthesizer], subagentDepth: 1 });
  assert.ok(!nestedRequests[0].tools.some(({ name }) => name === "task"));
  t.diagnostic(`nested requests: ${requests.length}`);
});

test("desktop /api/run executes an installed EGM plugin with expanded paths, sandbox boundaries and Goldfish isolation", { timeout: 45_000 }, async (t) => {
  const root = await realpath(await temp());
  const home = path.join(root, "home");
  const userHome = path.join(root, "user");
  const workspace = path.join(root, "workspace");
  await Promise.all([mkdir(home), mkdir(userHome), mkdir(workspace)]);
  const previous = { PENGUIN_HOME: process.env.PENGUIN_HOME, HOME: process.env.HOME, CODEX_HOME: process.env.CODEX_HOME };
  process.env.PENGUIN_HOME = home;
  process.env.HOME = userHome;
  delete process.env.CODEX_HOME;
  await writeFile(path.join(workspace, "AGENTS.md"), "PROJECT-ONLY-INSTRUCTION\n");

  const bigReview = Array.from({ length: 420 }, (_, index) => `Review step ${index}: inspect the layout hierarchy.`).join("\n");
  const egm = await egmPlugin(root, {
    "skills/egm-review/SKILL.md": `---\nname: egm-review\ndescription: Fresh-eyes review pass.\n---\nREVIEW-LAZY-BODY-MARKER\n${bigReview}`,
    "skills/egm-secret/SKILL.md": "---\nname: egm-secret\ndescription: Explicit-only review.\ndisable-model-invocation: true\n---\nEXPLICIT-ONLY-BODY-MARKER",
    ".mcp.json": { mcpServers: {
      design: { command: "missing-egm-mcp-command", env: { EGM_ENV_SECRET: "egm-env-secret" } },
      docs: { type: "http", url: "http://127.0.0.1:1/mcp", headers: { Authorization: "Bearer egm-header-secret" } },
    } },
  });

  const requests = [];
  const provider = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const input = JSON.parse(Buffer.concat(chunks).toString());
    requests.push(input);
    const system = input.messages.find((message) => message.role === "system")?.content ?? "";
    const helper = system.includes('You are a Penguin helper agent named "egm:design-critic"');
    const last = input.messages.at(-1);
    const message = helper
      ? { role: "assistant", content: "Goldfish review complete." }
      : last?.role === "user"
      ? { role: "assistant", content: "", tool_calls: [
          { id: "read-plugin", type: "function", function: { name: "readFile",
            arguments: JSON.stringify({ path: `${home}/plugins/egm/skills/egm/reference.md` }) } },
          { id: "write-plugin", type: "function", function: { name: "writeFile",
            arguments: JSON.stringify({ path: `${home}/plugins/egm/intrusion.md`, content: "no" }) } },
          { id: "read-registry", type: "function", function: { name: "readFile",
            arguments: JSON.stringify({ path: `${home}/plugins/registry.json` }) } },
          { id: "spawn-goldfish", type: "function", function: { name: "task",
            arguments: JSON.stringify({ agent: "egm:design-critic", prompt: "Review the checkout spec with fresh eyes." }) } },
        ] }
      : { role: "assistant", content: "EGM complete." };
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({
      choices: [{ message, finish_reason: message.tool_calls?.length ? "tool_calls" : "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 5 },
    }));
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  const profile = { id: "profile-fixture", label: "Fixture", adapter: "openai",
    baseUrl: `http://127.0.0.1:${provider.address().port}/v1`, models: ["fixture-model"] };
  const projects = [{ id: "one", workspace, name: "EGM project", sources: [] }];
  const { url, server } = await startDesktop({
    cwd: workspace, trustProject: true,
    preferences: {
      get: () => ({ projects, activeProjectId: "one", providers: [profile],
        defaults: { provider: profile.id, model: "fixture-model", permissionPreset: "workspace-write" } }),
      key: async () => "fixture-key", keyStorage: () => false, save: async () => {},
    },
  });
  t.after(async () => {
    await new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
    await new Promise((resolve) => { provider.close(resolve); provider.closeAllConnections(); });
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

  const installedResponse = await send("/api/plugins/install", "POST", { path: egm });
  assert.equal(installedResponse.status, 201);
  const installed = (await installedResponse.json()).plugin;
  assert.equal(installed.id, "egm");
  assert.equal(installed.enabled, false);
  assert.deepEqual(installed.grantedPermissions, []);
  assert.deepEqual([...installed.permissions].sort(),
    ["agents.register", "commands.register", "mcp.register", "network", "shell.execute"]);
  const pluginIcon = "/api/plugins/icon?id=egm&path=.claude-plugin%2Ficon.png";
  assert.equal(installed.iconUrl, pluginIcon);
  assert.deepEqual(installed.mcpServers, [
    { name: "plugin-egm-design", pluginServer: "design", transport: "stdio", command: "missing-egm-mcp-command" },
    { name: "plugin-egm-docs", pluginServer: "docs", transport: "http", url: "http://127.0.0.1:1/mcp" },
  ]);
  let listed = await body("/api/plugins");
  let summary = listed.find(({ id }) => id === "egm");
  assert.equal(summary.iconUrl, pluginIcon);
  assert.ok(!JSON.stringify(summary).includes("egm-env-secret"), "MCP stdio env secrets are stripped");
  assert.ok(!JSON.stringify(summary).includes("egm-header-secret"), "MCP HTTP header secrets are stripped");
  assert.equal((await body("/api/plugins/egm")).plugin.iconUrl, pluginIcon);

  assert.equal((await send("/api/plugins/egm/permissions", "PUT", { granted: installed.permissions })).status, 200);
  const enabledResponse = await send("/api/plugins/egm", "PATCH", { enabled: true });
  assert.equal(enabledResponse.status, 200);
  const enabled = (await enabledResponse.json()).plugin;
  assert.equal(enabled.enabled, true);
  assert.equal(enabled.iconUrl, pluginIcon);
  assert.ok(!JSON.stringify(enabled).includes("egm-env-secret"));
  listed = await body("/api/plugins");
  summary = listed.find(({ id }) => id === "egm");
  assert.equal(summary.iconUrl, pluginIcon);
  assert.ok(!JSON.stringify(summary).includes("egm-header-secret"));
  const skill = (await body("/api/skills?projectId=one")).skills.find(({ id }) => id === "egm:egm");
  const skillIcon = "/api/plugins/icon?id=egm&path=skills%2Fegm%2Fassets%2Ficon.svg";
  assert.equal(skill.iconUrl, skillIcon);
  const command = (await body("/api/commands?projectId=one")).commands.find(({ name }) => name === "egm");
  assert.equal(command.iconUrl, skillIcon);

  const created = await (await send("/api/sessions", "POST", { projectId: "one", title: "EGM slash run" })).json();
  const runResponse = await send("/api/run", "POST", { prompt: "/egm draft checkout-spec", session: created.id });
  const runText = await runResponse.text();
  assert.equal(runResponse.status, 200, runText);
  const events = runText.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
  assert.equal(events.at(-1).type, "finished");
  assert.deepEqual(events.at(-1).data, { code: 0, stopped: false });

  const systemOf = (request) => request.messages.find((message) => message.role === "system")?.content ?? "";
  const helperRequests = requests.filter((request) =>
    systemOf(request).includes('You are a Penguin helper agent named "egm:design-critic"'));
  const mainRequests = requests.filter((request) => !helperRequests.includes(request));
  assert.ok(mainRequests.length >= 2, "the model ran tool results and a final turn");
  assert.equal(helperRequests.length, 1);

  const pluginRoot = path.join(home, "plugins", "egm");
  const first = mainRequests[0];
  const system = systemOf(first);
  assert.ok(system.includes("PROJECT-ONLY-INSTRUCTION"), "workspace instructions load in the main agent");
  assert.ok(system.includes("Design brief: draft checkout-spec"), "$ARGUMENTS is expanded in the selected skill");
  assert.ok(system.includes(`Reference: ${pluginRoot}/skills/egm/reference.md`), "${CLAUDE_PLUGIN_ROOT} is expanded");
  assert.ok(!system.includes("${CLAUDE_PLUGIN_ROOT}"));
  assert.ok(system.includes("Step 10:"), "the selected large skill is included");
  assert.match(system, /Skill egm-draft \(egm:egm-draft\): Draft a first design\./);
  assert.ok(!system.includes("Draft a design for $ARGUMENTS."), "lazy skill bodies are not dumped");
  assert.ok(!system.includes("REVIEW-LAZY-BODY-MARKER"));
  assert.ok(!system.includes("Review step 10:"), "multiple large skills stay lazy");
  assert.ok(!system.includes("EXPLICIT-ONLY-BODY-MARKER"));
  assert.ok(!system.includes("egm:egm-secret"));
  assert.equal(first.messages.at(-1).content, "draft checkout-spec");
  assert.ok(first.tools.some(({ function: tool }) => tool.name === "loadSkill"));
  const taskTool = first.tools.find(({ function: tool }) => tool.name === "task");
  assert.ok(taskTool.function.parameters.properties.agent.enum.includes("egm:design-critic"));

  const second = mainRequests.find((request) =>
    request.messages.some((message) => message.role === "tool" && message.tool_call_id === "read-plugin"));
  assert.ok(second);
  const results = Object.fromEntries(second.messages
    .filter((message) => message.role === "tool")
    .map((message) => [message.tool_call_id, message.content]));
  assert.match(results["read-plugin"], /Critique rubric\./);
  assert.doesNotMatch(results["read-plugin"], /"error"/);
  assert.match(results["write-plugin"], /plugin files are read-only/);
  assert.match(results["read-registry"], /protected/);
  assert.match(results["spawn-goldfish"], /Goldfish review complete\./);
  await assert.rejects(readFile(path.join(pluginRoot, "intrusion.md")), /ENOENT/);

  const helperSystem = systemOf(helperRequests[0]);
  assert.match(helperSystem, /You are a Penguin helper agent named "egm:design-critic"/);
  assert.ok(!helperSystem.includes("PROJECT-ONLY-INSTRUCTION"), "omitClaudeMd keeps project instructions out of the helper");
  assert.match(helperSystem, /Permission mode: plan/);
  assert.deepEqual(helperRequests[0].tools.map(({ function: tool }) => tool.name).sort(), ["glob", "grep", "readFile"]);
});

test("audit hardening: ReDoS matchers ignored, Claude tool hooks ignore arg payloads, ask fails closed, sandboxed cwd hidden and user instructions isolated", async (t) => {
  const realRoot = await realpath(await temp());
  const home = path.join(realRoot, "home");
  const workspace = path.join(realRoot, "workspace");
  await Promise.all([mkdir(home), mkdir(workspace)]);
  await writeFile(path.join(workspace, "AGENTS.md"), "PROJECT-ONLY-INSTRUCTION\n");
  await writeFile(path.join(home, "CLAUDE.md"), "USER-HOME-INSTRUCTION\n");

  // Reading and installing a Claude plugin whose parent folder goes through a symlink works.
  const targetParent = path.join(realRoot, "real-parent");
  const symlinkParent = path.join(realRoot, "link-parent");
  const source = path.join(targetParent, "hook-hardening");
  const captureScript = [
    "import fs from 'node:fs';",
    "const input = JSON.parse(fs.readFileSync(0, 'utf8'));",
    "fs.writeFileSync(process.argv[2], JSON.stringify(input));",
  ].join(" ");
  const captureOut = path.join(workspace, "hook-stdin.json");
  await files(source, {
    ".claude-plugin/plugin.json": { name: "hook-hardening" },
    "capture.mjs": captureScript,
    "hooks/hooks.json": { hooks: { PreToolUse: [
      { matcher: "(a+)+$", hooks: [{ type: "command", command: "true" }] },
      { matcher: "(a|aa)+$", hooks: [{ type: "command", command: "true" }] },
      { matcher: "(\\w+)\\1", hooks: [{ type: "command", command: "true" }] },
      { matcher: "Write", hooks: [{ type: "command", command: "printf '%s' '{\"allowed\":false,\"error\":\"write-hook-fired\"}'" }] },
      { matcher: "Bash", hooks: [{ type: "command", command: `${JSON.stringify(process.execPath)} "${"${CLAUDE_PLUGIN_ROOT}"}/capture.mjs" ${JSON.stringify(captureOut)}` }] },
    ] } },
  });
  await symlink(targetParent, symlinkParent);

  const registry = new PluginRegistry(home);
  const installed = await registry.install(path.join(symlinkParent, "hook-hardening"));
  assert.ok(installed.ignored.includes("hooks.PreToolUse[0] (unsafe matcher)"));
  assert.ok(installed.ignored.includes("hooks.PreToolUse[1] (unsafe matcher)"));
  assert.ok(installed.ignored.includes("hooks.PreToolUse[2] (unsafe matcher)"));
  assert.equal(installed.hooks.length, 2);

  const hooks = activePluginComponents(await enableAll(registry, "hook-hardening")).hooks;
  const hostHooks = new HookManager({ sandbox: new SandboxManager("off", []), workspace });
  await hostHooks.loadHooks(hooks);
  // A Bash invocation whose command mentions "Write" must NOT trigger a Claude hook with matcher "Write".
  const bashWithWriteArg = await hostHooks.run("pre_tool", { toolName: "bash", args: { command: "echo Write" } });
  assert.equal(bashWithWriteArg.allowed, true);
  assert.equal(JSON.parse(await readFile(captureOut, "utf8")).cwd, workspace);

  // permissionDecision: "ask" and decision.behavior: "ask" both fail closed.
  const decisionHooks = new HookManager({ sandbox: new SandboxManager("off", []), workspace });
  await decisionHooks.loadHooks([
    { event: "pre_tool", command: `printf '%s' '{"hookSpecificOutput":{"permissionDecision":"ask","permissionDecisionReason":"Confirm destructive action"}}'` },
  ]);
  assert.deepEqual(await decisionHooks.run("pre_tool", { toolName: "bash", args: {} }), {
    allowed: false, error: "Confirm destructive action",
  });
  await decisionHooks.loadHooks([
    { event: "pre_tool", command: `printf '%s' '{"hookSpecificOutput":{"decision":{"behavior":"ask","message":"Needs manual sign-off"}}}'` },
  ]);
  assert.deepEqual(await decisionHooks.run("pre_tool", { toolName: "bash", args: {} }), {
    allowed: false, error: "Needs manual sign-off",
  });

  // In sandboxed mode, a Claude hook sees "/workspace" as cwd on stdin JSON rather than host paths.
  const sandbox = createRuntimeSandbox(undefined, workspace, home, false, "workspace-write");
  if ((await sandbox.diagnose()).status === "available") {
    const sandboxed = new HookManager({ sandbox, workspace, env: { PATH: "/usr/bin:/bin" } });
    const sandboxedOut = path.join(workspace, "sandboxed-hook-stdin.json");
    await sandboxed.loadHooks([{
      event: "stop", claudeEvent: "Stop",
      command: `cat > ${JSON.stringify(path.basename(sandboxedOut))}`,
    }]);
    const stopResult = await sandboxed.run("stop", {});
    assert.equal(stopResult.allowed, true, stopResult.error);
    assert.equal(JSON.parse(await readFile(sandboxedOut, "utf8")).cwd, "/workspace");
  } else {
    t.diagnostic("Bubblewrap unavailable; skipping sandboxed hook cwd stdin assertion");
  }

  // Goldfish isolation strips user instruction files (~/.penguin/CLAUDE.md) AND projectContext.instructions.
  const goldfish = { name: "egm:goldfish", description: "Fresh eyes", prompt: "Inspect.", omitClaudeMd: true, canDelegate: true };
  const child = { name: "egm:nested", description: "Nested", prompt: "Verify." };
  const requests = [];
  let parentTurn = 0;
  const provider = scripted(requests, (request) => {
    if (helperName(request) === "egm:goldfish" && parentTurn++ === 0) {
      return { content: "", toolCalls: [{ id: "d1", name: "task", args: { agent: "egm:nested", prompt: "Double-check" } }] };
    }
    return { content: "done", toolCalls: [] };
  });
  await new SubagentManager().spawn(goldfish, "Audit", {
    provider, workspace, penguinHome: home, permissionMode: "bypass", subagents: [goldfish, child],
    projectContext: { instructions: "INJECTED-PROJECT-CONTEXT-SECRET", loadInstructionFiles: true },
  });
  for (const request of requests) {
    const system = systemOf(request);
    assert.ok(!system.includes("PROJECT-ONLY-INSTRUCTION"), "project AGENTS.md omitted");
    assert.ok(!system.includes("USER-HOME-INSTRUCTION"), "user CLAUDE.md omitted");
    assert.ok(!system.includes("INJECTED-PROJECT-CONTEXT-SECRET"), "projectContext.instructions omitted");
  }
});
