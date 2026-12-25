import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { startDesktop, updateGlobalHooks } from "../../dist/desktop/server.mjs";

const put = async (file, value) => {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, typeof value === "string" ? value : JSON.stringify(value));
};
const reply = (value) => `printf '%s' '${JSON.stringify(value)}'`;
const context = (text) => reply({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: text } });

/** Two projects, an OpenAI-compatible provider that records requests, and preferences stored the way src/electron/keyring.ts does. */
async function fixture(t, { config = {}, project = {}, hooks } = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "penguin-hooks-api-")));
  const [home, one, two] = ["home", "one", "two"].map((name) => join(root, name));
  await Promise.all([home, one, two, join(root, "user")].map((folder) => mkdir(folder)));
  await put(join(home, "penguin.json"), { version: 1, sandbox: { mode: "off" }, ...config });
  await put(join(one, ".penguin/settings.json"), { version: 1, ui: { enterToSend: false }, ...project });
  const previous = { PENGUIN_HOME: process.env.PENGUIN_HOME, HOME: process.env.HOME, CODEX_HOME: process.env.CODEX_HOME };
  process.env.PENGUIN_HOME = home;
  process.env.HOME = join(root, "user");
  delete process.env.CODEX_HOME;

  const requests = [];
  const provider = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    requests.push(JSON.parse(body));
    response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ choices: [{
      message: { role: "assistant", content: "Done." }, finish_reason: "stop" }] }));
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  const profile = { id: "profile-fixture", label: "Fixture", adapter: "openai",
    baseUrl: `http://127.0.0.1:${provider.address().port}/v1`, models: ["fixture-model"] };
  const store = { hooks };
  const { url, server } = await startDesktop({ cwd: one, preferences: {
    get: () => ({ providers: [profile], defaults: { provider: profile.id, model: "fixture-model", permissionPreset: "full-access" },
      hooks: store.hooks, activeProjectId: "one",
      projects: [{ id: "one", workspace: one, name: "One", sources: [] }, { id: "two", workspace: two, name: "Two", sources: [] }] }),
    key: async () => "fixture-key", keyStorage: () => false,
    save: async (update) => { store.hooks = updateGlobalHooks(store.hooks, update); },
  } });
  t.after(async () => {
    for (const item of [server, provider]) await new Promise((resolve) => { item.close(resolve); item.closeAllConnections(); });
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  });
  const { origin, hash } = new URL(url);
  const call = async (route, method = "GET", data) => {
    const response = await fetch(origin + route, { method, body: data && JSON.stringify(data),
      headers: { "X-Penguin-Token": hash.slice(1), Origin: origin, "Content-Type": "application/json" } });
    return { status: response.status, body: await response.json() };
  };
  return { root, home, one, two, store, requests, call,
    list: async (projectId = "one") => (await call(`/api/hooks?projectId=${projectId}`)).body.hooks,
    settings: async () => JSON.parse(await readFile(join(one, ".penguin/settings.json"), "utf8")),
    trust: (trusted) => call("/api/trust", "PATCH", { projectId: "one", trusted, confirm: true }),
    toggle: (id, enabled, projectId = "one") => call("/api/capabilities", "PATCH", { runtime: "penguin", projectId, id, enabled }),
    run: async (prompt = "Hello") => {
      const response = await fetch(origin + "/api/run", { method: "POST", body: JSON.stringify({ prompt, projectId: "one" }),
        headers: { "X-Penguin-Token": hash.slice(1), Origin: origin, "Content-Type": "application/json" } });
      return (await response.text()).trim().split("\n").map((line) => JSON.parse(line));
    },
  };
}
const at = (id) => `/api/hooks/${encodeURIComponent(id)}`;
const brief = (items) => items.map(({ scope, event, status, reason, enabled }) => [scope, event, status, reason ?? null, enabled]);

test("hooks from every source add up: an empty desktop list hides none and no listing shows a command", async (t) => {
  const f = await fixture(t, { hooks: [],
    config: { hooks: [{ event: "stop", command: "SECRET-user" }, { event: "stop", command: "SECRET-user" }, { event: "no_such_event", command: "SECRET-odd" }] },
    project: { hooks: [{ event: "pre_tool", command: "SECRET-project", matcher: "Write", pluginId: "spoofed" }, "junk", { event: "stop" }] } });
  assert.deepEqual(brief(await f.list()), [
    ["project", "pre_tool", "needs-trust", "untrusted", false],
    ["config", "stop", "active", null, true],
    ["config", "no_such_event", "unavailable", "incompatible", false],
  ]);
  const [project, config] = await f.list();
  assert.equal(project.source, "This project");
  assert.equal(project.pluginId, undefined, "a settings file cannot claim a plugin");
  assert.deepEqual([project.editable, project.toggleable, config.editable, config.toggleable], [true, false, false, true]);
  assert.equal((await f.toggle(project.id, true)).status, 409, "a switch never replaces trust");

  await f.trust(true);
  assert.equal((await f.list())[0].status, "active");
  const boot = (await f.call("/api/bootstrap")).body;
  assert.deepEqual(boot.hooks, await f.list());
  assert.deepEqual(boot.integrations.hooks.items.map(({ id }) => id), boot.hooks.map(({ id }) => id));
  for (const route of ["/api/bootstrap", "/api/hooks", "/api/capabilities", "/api/plugins", "/api/search?q=stop"]) {
    assert.doesNotMatch(JSON.stringify((await f.call(route)).body), /SECRET-/, route);
  }
  assert.equal((await f.call(at(project.id))).body.hook.command, "SECRET-project");
  const edit = await f.call(at(config.id), "PATCH", { command: "true" });
  assert.deepEqual([edit.status, edit.body.code], [403, "hook_protected"]);
});

test("saving a hook for all projects never copies project or penguin.json hooks", async (t) => {
  const f = await fixture(t, { config: { hooks: [{ event: "stop", command: "user" }] }, project: { hooks: [{ event: "stop", command: "project" }] } });
  await f.trust(true);
  const created = await f.call("/api/hooks", "POST", { scope: "global", event: "stop", command: "mine", timeoutMs: "900" });
  assert.equal(created.status, 201);
  assert.equal(created.body.hook.source, "All projects");
  // The older settings route does not copy either.
  assert.equal((await f.call("/api/preferences", "PUT", { kind: "hook", event: "compact", command: "legacy", matcher: "", timeoutMs: "5000" })).status, 200);
  assert.deepEqual(f.store.hooks, [{ event: "stop", command: "mine", timeoutMs: 900 }, { event: "compact", command: "legacy", timeoutMs: 5000 }]);
  assert.deepEqual((await f.list("two")).map(({ scope }) => scope), ["config", "global", "global"]);
  assert.equal((await f.call("/api/hooks", "POST", { scope: "global", event: "stop", command: "mine" })).body.code, "hook_exists");
  for (const bad of [{ event: "nope" }, { command: " " }, { matcher: "(a+)+$" }, { timeoutMs: 1 }, { scope: "config" }, { env: {} }]) {
    const result = await f.call("/api/hooks", "POST", { scope: "global", event: "stop", command: "other", ...bad });
    assert.deepEqual([result.status, result.body.code], [400, "invalid_hook"], JSON.stringify(bad));
  }
});

test("project hooks are edited, moved and removed in the project file under trust", async (t) => {
  const f = await fixture(t, { project: { hooks: [{ event: "stop", command: "old", custom: 1 }] } });
  let [hook] = await f.list();
  const refused = await f.call(at(hook.id), "PATCH", { scope: "global" });
  assert.deepEqual([refused.status, refused.body.code], [403, "project_untrusted"]);
  assert.equal(f.store.hooks, undefined);

  // Saving in an untrusted project is possible but grants nothing.
  hook = (await f.call(at(hook.id), "PATCH", { command: "new", matcher: "x" })).body.hook;
  assert.equal(hook.status, "needs-trust");
  assert.deepEqual((await f.settings()).hooks, [{ event: "stop", command: "new", custom: 1, matcher: "x", timeoutMs: 5000 }]);
  assert.equal((await f.settings()).ui.enterToSend, false, "other project settings stay");
  assert.equal((await f.call("/api/trust?projectId=one")).body.trusted, false);

  await f.trust(true);
  hook = (await f.call(at(hook.id), "PATCH", { scope: "global", matcher: "" })).body.hook;
  assert.deepEqual([hook.scope, hook.status, hook.matcher], ["global", "active", undefined]);
  assert.equal((await f.settings()).hooks, undefined);
  assert.deepEqual(f.store.hooks, [{ event: "stop", command: "new", timeoutMs: 5000 }]);

  // Back again, over a copy the project already has: one hook remains.
  await put(join(f.one, ".penguin/settings.json"), { version: 1, hooks: [{ event: "stop", command: "new" }] });
  assert.deepEqual((await f.list()).map(({ scope }) => scope), ["global"]);
  hook = (await f.call(at(hook.id), "PATCH", { scope: "project" })).body.hook;
  assert.equal(hook.scope, "project");
  assert.deepEqual(f.store.hooks, []);
  assert.equal((await f.settings()).hooks.length, 1);

  assert.equal((await f.call(`${at(hook.id)}?projectId=one`, "DELETE")).body.deleted, true);
  assert.deepEqual(await f.list(), []);
  assert.equal((await f.call(at(hook.id), "DELETE")).body.code, "hook_not_found");
});

test("off choices follow an edit in every project and adding a hook again switches it on", async (t) => {
  const f = await fixture(t, { hooks: [{ event: "stop", command: "a" }] });
  const [hook] = await f.list();
  assert.equal((await f.toggle(hook.id, false, "two")).status, 200);
  const edited = (await f.call(at(hook.id), "PATCH", { command: "b" })).body.hook;
  assert.notEqual(edited.id, hook.id);
  assert.equal(edited.enabled, true);
  assert.deepEqual(brief(await f.list("two")), [["global", "stop", "off", "user", false]]);
  await f.toggle(edited.id, false);
  await f.call(at(edited.id), "DELETE");
  assert.equal((await f.call("/api/hooks", "POST", { scope: "global", event: "stop", command: "b" })).body.hook.enabled, true);
});

test("plugin hooks have their own switch, keep the plugin's grants and add session context", { timeout: 45_000 }, async (t) => {
  const f = await fixture(t, { config: { hooks: [{ event: "session_start", command: context("from penguin.json") }] },
    project: { hooks: [{ event: "session_start", command: context("from the project") }] } });
  await put(join(f.root, "src/.claude-plugin/plugin.json"), { name: "powers", version: "1.0.0" });
  await put(join(f.root, "src/hooks/hooks.json"), { hooks: { SessionStart: [{ matcher: "startup|clear|compact", hooks: [
    { type: "command", command: `: PLUGIN-SECRET; ${context("You have powers.")}` },
    { type: "command", command: context("Second hook.") }] }] } });
  const { plugin } = (await f.call("/api/plugins/install", "POST", { path: join(f.root, "src") })).body;
  const pluginHooks = async () => (await f.list()).filter(({ scope }) => scope === "plugin");
  assert.deepEqual((await pluginHooks()).map(({ status, reason, toggleable }) => [status, reason, toggleable]),
    [["off", "disabled", false], ["off", "disabled", false]]);
  await f.call("/api/plugins/powers/permissions", "PUT", { granted: plugin.permissions });
  await f.call("/api/plugins/powers", "PATCH", { enabled: true });

  const [first, second] = await pluginHooks();
  assert.deepEqual([first.source, first.pluginId, first.claudeEvent, first.status, first.editable], ["powers", "powers", "SessionStart", "active", false]);
  assert.equal((await f.call(at(first.id))).status, 403);
  for (const route of ["/api/bootstrap", "/api/hooks", "/api/plugins", "/api/plugins/powers"]) {
    assert.doesNotMatch(JSON.stringify((await f.call(route)).body), /PLUGIN-SECRET/, route);
  }

  assert.equal((await f.toggle(second.id, false)).status, 200);
  const granted = (await f.call("/api/plugins/powers")).body.plugin;
  assert.deepEqual([granted.enabled, granted.grantedPermissions], [true, plugin.permissions]);
  const events = await f.run();
  assert.equal(events.at(-1).data.code, 0, JSON.stringify(events));
  const system = f.requests.at(-1).messages[0].content;
  assert.match(system, /You have powers\./);
  assert.match(system, /from penguin\.json/);
  assert.doesNotMatch(system, /Second hook|from the project/, "switched off and untrusted hooks do not run");

  await f.trust(true);
  await f.run();
  assert.match(f.requests.at(-1).messages[0].content, /from the project/);

  // The plugin's own switch in this project covers all its hooks.
  await f.toggle("plugin:powers", false);
  assert.deepEqual((await pluginHooks()).map(({ reason }) => reason), ["dependency", "user"]);
});

test("a hook can carry the user's own name, which lists show without the command", async (t) => {
  const f = await fixture(t);
  await f.trust(true);
  const created = await f.call("/api/hooks", "POST", { projectId: "one", scope: "project", event: "pre_tool",
    command: "exit 0", matcher: "^bash$", name: "  Block shell in tests  " });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const [listed] = await f.list();
  assert.deepEqual([listed.name, listed.event, listed.command], ["Block shell in tests", "pre_tool", undefined]);
  assert.equal((await f.settings()).hooks[0].name, "Block shell in tests");
  const renamed = (await f.call(`${at(listed.id)}?projectId=one`, "PATCH", { name: "" })).body.hook;
  assert.equal(renamed.name, undefined, "an empty name removes it");
  assert.equal((await f.settings()).hooks[0].name, undefined);
  const long = await f.call("/api/hooks", "POST", { projectId: "one", scope: "project", event: "stop", command: "x", name: "n".repeat(81) });
  assert.equal(long.status, 400);
});

test("a settings file that cannot be read is reported with its path until it is repaired", async (t) => {
  const f = await fixture(t);
  const file = join(f.home, "penguin.json");
  const settings = await readFile(file, "utf8");
  const routes = ["/api/bootstrap", "/api/hooks", "/api/permissions"];
  await rm(file);
  await mkdir(file);
  for (const route of routes) {
    const { status, body } = await f.call(route);
    assert.equal(status, 409, route);
    assert.equal(body.code, "config_invalid", route);
    assert.ok(body.error.startsWith(`Cannot read the settings file ${file}: it is a folder.`), body.error);
  }
  assert.match(JSON.stringify(await f.run()), /Cannot read the settings file/);
  assert.equal(f.requests.length, 0, "no model request without the user's rules");
  await rm(file, { recursive: true });
  await writeFile(file, settings);
  for (const route of routes) assert.equal((await f.call(route)).status, 200, route);
});
