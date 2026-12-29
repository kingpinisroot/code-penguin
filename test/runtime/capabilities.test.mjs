import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { capabilityInventory, CapabilityStore, resolveCapabilities, nativeCapabilities, codexCapabilities,
  acpCapabilities } from "../../src/runtime/capabilities.ts";
import { prepareRuntimeMcp, sharedMcpRuntimes } from "../../src/desktop/runtime-mcp.ts";
import { runtimes } from "../../src/runtime/registry.ts";
import { startDesktop } from "../../src/desktop/server.ts";
import { nodeLauncher } from "../fixtures/childProcess.mjs";

const skill = { id: "guide", name: "Guide", description: "Fixture", instructions: "private-body" };
const config = {
  skills: [skill], hooks: [{ event: "stop", command: "secret-hook-command" }],
  mcpServers: {
    safe: { transport: "http", url: "https://example.test", shareWithAntigravity: true },
    unsafe: { transport: "http", url: "http://example.test", shareWithAntigravity: true },
    private: { transport: "stdio", command: "not-shared" },
  },
};

test("runtime activation honors dependency, conflict, trust, permissions and vendor ownership", async () => {
  const plugin = { id: "p", name: "p", enabled: true, compatible: true, permissions: ["commands.register"],
    grantedPermissions: ["commands.register"], commands: [{ name: "p", skillId: "guide" }] };
  const entries = capabilityInventory(config, [{ ...skill, id: "external", trusted: false, sourcePath: "/external" }],
    [plugin, { ...plugin, id: "missing", grantedPermissions: [] }], new Set(["safe", "unsafe"]));
  const resolve = (adapter, choices) => Object.fromEntries(resolveCapabilities(entries, adapter, choices).map((entry) => [entry.id, entry]));
  const native = resolve(nativeCapabilities, { "skill:guide": false });
  assert.equal(native["plugin:p"].reason, "dependency");
  assert.equal(native["plugin:missing"].reason, "missing-permission");
  assert.equal(native["skill:external"].reason, "untrusted");
  assert.equal(resolve(nativeCapabilities)["plugin:p"].state, "active");
  assert.equal(resolve(codexCapabilities)["skill:guide"].reason, "opt-in");
  assert.equal(resolve(codexCapabilities)["mcp:safe"].state, "vendor-managed");
  const acp = resolve(acpCapabilities);
  assert.equal(acp["mcp:unsafe"].state, "unsupported");
  assert.equal(acp["mcp:private"].state, "unsupported");
  assert.equal(acp["mcp:safe"].state, "active");
  const shared = await prepareRuntimeMcp(runtimes.antigravity, new Set(["mcp:safe"]), config.mcpServers,
    { oauth: async () => "fixture-oauth" });
  assert.deepEqual(shared.shared.map(({ name }) => name), ["safe"]);
  assert.equal(shared.shared[0].headers[0].value, "Bearer fixture-oauth");
  const duplicate = capabilityInventory({ skills: [skill, skill] }, [], []);
  assert.equal(resolveCapabilities(duplicate, nativeCapabilities)[0].reason, "conflict");
  entries[0].conflicts = ["mcp:safe"];
  const conflict = resolve(nativeCapabilities);
  assert.equal(conflict["skill:guide"].reason, "conflict");
  assert.equal(conflict["plugin:p"].reason, "dependency");
});

test("desktop resolves persisted choices per runtime and workspace without returning commands, credentials or instructions", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "penguin-activation-"));
  const home = join(root, "home");
  const workspace = join(root, "work");
  await Promise.all([mkdir(home), mkdir(workspace)]);
  const previous = process.env.PENGUIN_HOME;
  process.env.PENGUIN_HOME = home;
  t.after(async () => {
    if (previous === undefined) delete process.env.PENGUIN_HOME;
    else process.env.PENGUIN_HOME = previous;
    await rm(root, { force: true, recursive: true });
  });
  const peer = new URL("./peer.mjs", import.meta.url).pathname;
  const oldPath = process.env.PATH;
  process.env.PATH = root + ":" + oldPath;
  t.after(() => { process.env.PATH = oldPath; });
  await writeFile(join(root, "codex"), nodeLauncher(peer), { mode: 0o700 });
  const prefs = { skills: [skill], hooks: config.hooks, mcp: { safe: { ...config.mcpServers.safe, authType: "bearer", authToken: "encrypted-private" } } };
  const { server, url } = await startDesktop({ cwd: workspace, preferences: { get: () => prefs, keyStorage: () => true } });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const { origin, hash } = new URL(url);
  const api = (path, method = "GET", data) => fetch(origin + path, { method, body: JSON.stringify(data),
    headers: { Origin: origin, "Content-Type": "application/json", "X-Penguin-Token": hash.slice(1) } });
  const list = async (runtime) => (await (await api("/api/capabilities?includeInactive=true&runtime=" + runtime)).json()).entries;
  const toggle = async (runtime, id, enabled) => api("/api/capabilities", "PATCH", { runtime, id, enabled });
  const entries = await list("penguin");
  const hook = entries.find(({ type }) => type === "hook");
  assert.doesNotMatch(JSON.stringify(entries), /private-body|secret-hook-command|encrypted-private/);
  assert.equal((await toggle("penguin", "skill:guide", false)).status, 200);
  assert.equal((await toggle("penguin", hook.id, false)).status, 200);
  // Skills have one global choice: turning one off in a runtime turns it off in all of them.
  assert.equal((await list("penguin")).find(({ id }) => id === "skill:guide").reason, "user");
  assert.equal((await list("codex")).find(({ id }) => id === "skill:guide").reason, "user");
  assert.equal((await toggle("antigravity", "mcp:safe", false)).status, 200);
  assert.equal((await toggle("antigravity", hook.id, true)).status, 409);
  assert.equal((await toggle("codex", "mcp:safe", true)).status, 409);
  assert.equal((await list("antigravity")).find(({ id }) => id === "mcp:safe").state, "disabled");
  assert.equal((await list("penguin")).find(({ id }) => id === "mcp:safe").state, "active");
  const commands = async () => (await (await api("/api/commands")).json()).commands.map(({ name }) => name);
  assert.ok(!(await commands()).includes("guide"));
  // Enabling records the definition's revision, which also opts it in for Codex.
  assert.equal((await toggle("codex", "skill:guide", true)).status, 200);
  assert.equal((await list("codex")).find(({ id }) => id === "skill:guide").state, "active");
  assert.equal((await list("penguin")).find(({ id }) => id === "skill:guide").state, "active");
  assert.ok((await commands()).includes("guide"));
  const state = await new CapabilityStore(home, workspace, "penguin").read();
  assert.equal(state[hook.id], false);
  assert.deepEqual(await new CapabilityStore(home, root, "penguin").read(), {});
  for (const file of await readdir(join(home, "capabilities"))) {
    assert.doesNotMatch(await readFile(join(home, "capabilities", file), "utf8"), /private-body|secret-hook-command|encrypted-private/);
  }
  const descriptors = (await (await api("/api/runtimes")).json()).descriptors;
  assert.deepEqual(descriptors.map(({ id }) => id), Object.keys(runtimes));
  const boot = await (await api("/api/bootstrap")).json();
  assert.equal(boot.capabilities.activeByRuntime.codex, 1);
  const run = await api("/api/run", "POST", { runtime: "codex", prompt: "skill" });
  assert.match(await run.text(), /private-body/);
  prefs.skills = [{ ...skill, instructions: "changed" }];
  assert.equal((await list("codex")).find(({ id }) => id === "skill:guide").reason, "opt-in");
  const interactive = await api("/api/run", "POST", { runtime: "codex", prompt: "interactive" });
  const events = [];
  let buffer = "";
  for await (const chunk of interactive.body.pipeThrough(new TextDecoderStream())) {
    const lines = (buffer + chunk).split("\n");
    buffer = lines.pop();
    for (const line of lines) {
      const { type, data } = JSON.parse(line);
      events.push(type);
      if (type !== "approval") continue;
      const fields = data.kind === "input" ? { answers: { q: ["blue"] } } : { content: { yes: true } };
      assert.equal((await api("/api/approval", "POST", { id: data.id, allow: true, ...fields })).status, 200);
    }
  }
  assert.deepEqual(events.filter((type) => type.startsWith("approval")), ["approval", "approval_closed", "approval", "approval_closed"]);
  assert.ok(!events.includes("error"));
});

test("HTTPS and local MCP sharing is per runtime; the legacy Antigravity flag keeps its meaning", async () => {
  const { mcpShareRuntimes, sharedMcpRuntimes, sharedMcpNames } = await import("../../src/desktop/runtime-mcp.ts");
  const { opencodeCapabilities, claudeCapabilities, museCapabilities, acpCapabilitiesFor } = await import("../../src/runtime/capabilities.ts");
  const { MCP_GRANT_RUNTIMES } = await import("../../src/desktop/mcp-preferences.ts");
  const { runtimeFor, runtimeDescriptors } = await import("../../src/runtime/registry.ts");
  const servers = {
    legacy: { transport: "http", url: "https://legacy.test", shareWithAntigravity: true },
    both: { transport: "http", url: "https://both.test", shareWithRuntimes: ["antigravity", "opencode", "codex"] },
    opencode: { transport: "http", url: "https://opencode.test", shareWithRuntimes: ["opencode"], authType: "bearer" },
    insecure: { transport: "http", url: "http://insecure.test", shareWithRuntimes: ["opencode"] },
    credentials: { transport: "http", url: "https://user:pass@creds.test", shareWithRuntimes: ["opencode"] },
    local: { transport: "stdio", command: "x", shareWithRuntimes: ["opencode", "muse"] },
    blank: { transport: "stdio", command: "  ", shareWithRuntimes: ["opencode"] },
  };
  assert.deepEqual(mcpShareRuntimes(servers.legacy), ["antigravity"]);
  assert.deepEqual(mcpShareRuntimes(servers.both), ["antigravity", "opencode"], "only ACP runtimes can be listed");
  assert.deepEqual([...sharedMcpRuntimes(servers)], [["legacy", ["antigravity"]], ["both", ["antigravity", "opencode"]],
    ["opencode", ["opencode"]], ["local", ["opencode", "muse"]]], "local servers with a command are shared through the loopback proxy");
  assert.deepEqual([...sharedMcpNames(servers)], ["legacy", "both", "opencode", "local"]);
  const entries = capabilityInventory({ mcpServers: servers, skills: [skill] }, [], [], sharedMcpRuntimes(servers));
  const states = (adapter) => Object.fromEntries(resolveCapabilities(entries, adapter, { "skill:guide": entries[0].revision })
    .map(({ id, state }) => [id, state]));
  assert.deepEqual(states(acpCapabilitiesFor("antigravity")), { "skill:guide": "unsupported", "mcp:legacy": "active", "mcp:both": "active",
    "mcp:opencode": "unsupported", "mcp:insecure": "unsupported", "mcp:credentials": "unsupported", "mcp:local": "unsupported",
    "mcp:blank": "unsupported" });
  assert.deepEqual(states(opencodeCapabilities), { "skill:guide": "active", "mcp:legacy": "unsupported", "mcp:both": "active",
    "mcp:opencode": "active", "mcp:insecure": "unsupported", "mcp:credentials": "unsupported", "mcp:local": "active",
    "mcp:blank": "unsupported" });
  assert.equal(resolveCapabilities(entries, opencodeCapabilities)[0].reason, "opt-in");
  assert.equal(resolveCapabilities(entries, museCapabilities)[0].reason, "opt-in");
  assert.equal(states(museCapabilities)["mcp:local"], "active");
  assert.equal(states(museCapabilities)["mcp:legacy"], "unsupported");
  assert.deepEqual(new Set(Object.values(states(claudeCapabilities))), new Set(["active", "vendor-managed"]));
  const opencode = await prepareRuntimeMcp(runtimes.opencode, new Set(["mcp:legacy", "mcp:both", "mcp:opencode", "mcp:insecure"]), servers,
    { oauth: async () => undefined, token: async (name) => name === "opencode" ? "fixture-token" : undefined });
  assert.deepEqual(opencode.shared.map(({ name }) => name), ["both", "opencode"]);
  assert.deepEqual(opencode.proxiedStdio, {}, "local servers are proxied only when active");
  assert.deepEqual(opencode.shared[1].headers, [{ name: "Authorization", value: "Bearer fixture-token" }]);
  const antigravity = await prepareRuntimeMcp(runtimes.antigravity, new Set(["mcp:legacy", "mcp:both", "mcp:opencode"]), servers,
    { oauth: async () => undefined });
  assert.deepEqual(antigravity.shared.map(({ name }) => name), ["legacy", "both"]);
  const claude = await prepareRuntimeMcp(runtimes.claude, new Set(["mcp:both"]), servers, { oauth: async () => "x" });
  assert.deepEqual([claude.shared, claude.local], [[], {}], "Claude Code keeps its own MCP configuration");
  const reserved = await prepareRuntimeMcp(runtimes.opencode,
    new Set(["mcp:penguin_orchestrator", "mcp:Penguin_Orchestrator", "mcp:penguin-orchestrator", "mcp:Penguin.Orchestrator", "mcp:both"]),
    { ...servers, penguin_orchestrator: { ...servers.both }, Penguin_Orchestrator: { ...servers.both },
      "penguin-orchestrator": { ...servers.both }, "Penguin.Orchestrator": { ...servers.both } },
    { oauth: async () => undefined, unavailable() {} });
  assert.deepEqual(reserved.shared.map(({ name }) => name), ["both"],
    "the delegation server name is reserved regardless of case or punctuation normalization");
  assert.equal(sharedMcpRuntimes({ ...servers, penguin_orchestrator: { ...servers.both },
    "penguin-orchestrator": { ...servers.both }, "Penguin.Orchestrator": { ...servers.both } }).size, 4);
  assert.deepEqual([...MCP_GRANT_RUNTIMES], ["penguin", "antigravity", "opencode", "muse"]);
  assert.equal(runtimeFor("muse"), runtimes.muse);
  assert.equal(runtimeFor("opencode"), runtimes.opencode);
  assert.equal(runtimeFor("claude"), runtimes.claude);
  const descriptors = await runtimeDescriptors();
  assert.deepEqual(descriptors.map(({ id }) => id), ["penguin", "codex", "antigravity", "opencode", "claude", "muse"]);
  assert.ok(descriptors.every((descriptor) => !("searchDirectories" in descriptor) && !("command" in descriptor)));
});

test("shared local MCP servers are prepared for the loopback proxy with their unlocked credential", async () => {
  const servers = {
    tool: { transport: "stdio", command: "tool-mcp", args: ["--x"], env: { MODE: "a" }, authEnv: "TOOL_KEY", authToken: "encrypted",
      shareWithRuntimes: ["opencode"] },
    plain: { transport: "stdio", command: "plain-mcp", shareWithRuntimes: ["opencode", "antigravity"] },
    off: { transport: "stdio", command: "off-mcp", shareWithRuntimes: ["opencode"], disabled: true },
    unshared: { transport: "stdio", command: "unshared-mcp" },
    penguin_orchestrator: { transport: "stdio", command: "shadow", shareWithRuntimes: ["opencode"] },
  };
  const active = new Set(Object.keys(servers).map((name) => `mcp:${name}`));
  const opencode = await prepareRuntimeMcp(runtimes.opencode, active, servers,
    { token: async (name) => name === "tool" ? "tool-secret" : undefined, oauth: async () => undefined, unavailable: () => assert.fail("unexpected") });
  assert.deepEqual(Object.keys(opencode.proxiedStdio), ["tool", "plain"]);
  assert.deepEqual(opencode.proxiedStdio.tool, { transport: "stdio", command: "tool-mcp", args: ["--x"], env: { MODE: "a", TOOL_KEY: "tool-secret" },
    authEnv: "TOOL_KEY", authToken: undefined, shareWithRuntimes: ["opencode"] });
  assert.deepEqual(opencode.shared, []);
  assert.deepEqual(opencode.local, {});
  assert.ok(opencode.secrets.includes("tool-secret"));
  const antigravity = await prepareRuntimeMcp(runtimes.antigravity, active, servers, { oauth: async () => undefined, unavailable() {} });
  assert.deepEqual(Object.keys(antigravity.proxiedStdio), ["plain"]);
  const penguin = await prepareRuntimeMcp(runtimes.penguin, new Set(["mcp:plain"]), servers, { oauth: async () => undefined, unavailable() {} });
  assert.deepEqual([Object.keys(penguin.local), penguin.proxiedStdio], [["plain"], {}], "Penguin runs local servers itself");
  await assert.rejects(prepareRuntimeMcp(runtimes.opencode, new Set(["mcp:tool"]), servers,
    { token: async () => undefined, oauth: async () => undefined, unavailable() {} }), /Unlock the saved credential for MCP server tool/);
});

test("credentials unlocked for local Penguin MCP servers are collected for redaction", async () => {
  const servers = {
    brave: { transport: "stdio", command: "brave-mcp", authEnv: "BRAVE_API_KEY", authToken: "encrypted" },
    local: { transport: "http", url: "http://127.0.0.1:9/mcp", authType: "bearer", authToken: "encrypted" },
    basic: { transport: "http", url: "http://127.0.0.1:9/mcp", authType: "basic", authToken: "encrypted" },
    keyed: { transport: "http", url: "http://127.0.0.1:9/mcp", authType: "api-key", authHeaderName: "X-Key", authToken: "encrypted" },
    plain: { transport: "stdio", command: "plain-mcp" },
  };
  const tokens = { brave: "brave-secret", local: "local-secret", basic: "user:basic-secret", keyed: "keyed-secret" };
  const active = new Set(Object.keys(servers).map((name) => `mcp:${name}`));
  const prepared = await prepareRuntimeMcp(runtimes.penguin, active, servers,
    { token: async (name) => tokens[name], oauth: async () => undefined, unavailable: () => assert.fail("unexpected") });
  assert.equal(prepared.local.brave.env.BRAVE_API_KEY, "brave-secret");
  assert.equal(prepared.local.local.authToken, "local-secret");
  assert.deepEqual(prepared.local.plain, servers.plain);
  for (const secret of ["brave-secret", "local-secret", "Bearer local-secret", "user:basic-secret",
    `Basic ${Buffer.from("user:basic-secret").toString("base64")}`, Buffer.from("user:basic-secret").toString("base64"), "keyed-secret"]) {
    assert.ok(prepared.secrets.includes(secret), secret);
  }
  assert.deepEqual(prepared.shared, []);
  // A malformed credential is still redacted; the connection reports the error later.
  const malformed = await prepareRuntimeMcp(runtimes.penguin, new Set(["mcp:basic"]), servers,
    { token: async () => "no-colon", oauth: async () => undefined, unavailable: () => {} });
  assert.deepEqual(malformed.secrets, ["no-colon", Buffer.from("no-colon").toString("base64")]);
});
