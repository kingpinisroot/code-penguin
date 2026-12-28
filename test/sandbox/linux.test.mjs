import assert from "node:assert/strict";
import { once } from "node:events";
import { link, mkdir, mkdtemp, readFile, readlink, rm, symlink, writeFile } from "node:fs/promises";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SandboxManager } from "../../src/sandbox/manager.ts";
import { LinuxBubblewrapProvider, linuxSandboxArgs } from "../../src/sandbox/linux.ts";
import { resolveRuntimeVisibility } from "../../src/sandbox/runtime.ts";
import { bash } from "../../src/tools/bash.ts";
import { HookManager } from "../../src/hooks/manager.ts";
import { inlineScanner } from "../fixtures/inline-scanner.mjs";

async function setup(t) {
  const temp = await mkdtemp(join(tmpdir(), "penguin-real-sandbox-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const workspace = join(temp, "project");
  await mkdir(workspace);
  const diagnostic = await new SandboxManager("workspace-write", [], workspace).diagnose();
  if (diagnostic.status !== "available") t.skip(`Bubblewrap unavailable: ${diagnostic.detail}`);
  return { temp, workspace };
}
/** Deny rules without the defaults: only these absolute paths. */
const denyRules = (workspaceRoot, paths = []) =>
  ({ workspaceRoot, basenames: new Set(), paths, statePaths: new Set(), pluginRoots: [] });
const quote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";

test("read roots are mounted read-only and deny paths below them are masked", async (t) => {
  const temp = await mkdtemp(join(tmpdir(), "penguin-read-roots-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const workspace = join(temp, "project");
  const readRoot = join(temp, "shared");
  const secretFile = join(readRoot, "secret.txt");
  const secretDir = join(readRoot, "private");
  await Promise.all([mkdir(workspace), mkdir(readRoot)]);
  await mkdir(secretDir);
  await writeFile(secretFile, "secret");
  const args = await linuxSandboxArgs({
    workspace, cwd: workspace, mode: "workspace-write", network: "blocked",
    readPaths: [readRoot], denyPaths: [secretFile, secretDir], denyRules: denyRules(workspace),
  });
  assert.ok(args.includes(readRoot), "read root is mounted");
  // A root of "/" is rejected so the sandbox's private /proc, /dev and /tmp survive.
  await assert.rejects(linuxSandboxArgs({
    workspace, cwd: workspace, mode: "workspace-write", network: "blocked",
    readPaths: ["/"], denyPaths: [], denyRules: denyRules(workspace),
  }), /cannot contain \//);
  await assert.rejects(linuxSandboxArgs({
    workspace, cwd: workspace, mode: "workspace-write", network: "blocked",
    readPaths: ["/tmp"], denyPaths: [], denyRules: denyRules(workspace),
  }), /cannot contain \/tmp/);
  const joined = args.join(" ");
  assert.ok(joined.includes(`--ro-bind /dev/null ${secretFile}`));
  assert.ok(joined.includes(`--tmpfs ${secretDir} --remount-ro`));
});

test("a configured read root is readable but not writable in the isolated shell", async (t) => {
  const { temp, workspace } = await setup(t);
  const readRoot = join(temp, "shared");
  await mkdir(readRoot);
  await writeFile(join(readRoot, "note.txt"), "readable");
  const sandbox = new SandboxManager("workspace-write", [], workspace, [], "blocked", undefined, false, [], [readRoot]);
  const result = await bash({
    command: `set -eu; cat ${quote(join(readRoot, "note.txt"))}; if (echo changed > ${quote(join(readRoot, "note.txt"))}) 2>/dev/null; then exit 40; fi; echo ok`,
  }, { workspace, sandbox });
  assert.equal(result.exitCode, 0, result.stderr);
  assert.match(result.stdout, /readable/);
  assert.equal(await readFile(join(readRoot, "note.txt"), "utf8"), "readable");
});

test("a runtime mount containing the workspace preserves hard link masks in both views", async (t) => {
  const { temp, workspace } = await setup(t);
  const tool = join(temp, "tool");
  await writeFile(tool, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  await writeFile(join(temp, "package.json"), "{}");
  const outside = await mkdtemp(join(tmpdir(), "penguin-external-"));
  t.after(() => rm(outside, { recursive: true, force: true }));
  await writeFile(join(outside, "file"), "dummy");
  await link(join(outside, "file"), join(workspace, "alias"));
  const sandbox = new SandboxManager("workspace-write", [], workspace, [], "blocked", undefined, false, [tool]);
  const result = await bash({ command: `test -x '${tool}' && test ! -s alias && test ! -s '${workspace}/alias'` }, { workspace, sandbox });
  assert.equal(result.exitCode, 0, result.stderr);
});

test("sandbox startup tolerates ordinary file removal and replacement during a directory listing", async (t) => {
  const { workspace } = await setup(t);
  const removed = join(workspace, "removed.tmp");
  const replaced = join(workspace, "replaced.tmp");
  await writeFile(removed, "obsolete");
  await writeFile(replaced, "temporary output");
  const { readdirSync } = fsSync;
  const scan = t.mock.method(fsSync, "readdirSync", (directory, ...options) => {
    const entries = readdirSync(directory, ...options);
    if (fsSync.realpathSync(directory) === workspace) {
      fsSync.rmSync(removed, { force: true });
      fsSync.rmSync(replaced, { recursive: true, force: true });
      fsSync.mkdirSync(replaced);
    }
    return entries;
  });
  const sandbox = new SandboxManager("workspace-write", [], workspace, [], "blocked", undefined, false, [], [],
    new LinuxBubblewrapProvider(inlineScanner()));
  const result = await bash({ command: "set -eu; test -d replaced.tmp; test ! -e removed.tmp; uname -s; grep '^ID=' /etc/os-release; test -x /usr/bin/git" },
    { workspace, sandbox });
  assert.ok(scan.mock.callCount() > 0);
  assert.equal(result.exitCode, 0, result.stderr);
  assert.match(result.stdout, /^Linux\nID=/);
  assert.equal(result.isolation, "bubblewrap-required");
});

test("workspaces with thousands of protected hard links can launch without exposing them", async (t) => {
  const { temp, workspace } = await setup(t);
  const outside = join(temp, "outside.txt");
  await writeFile(outside, "outside");
  const dependencies = join(workspace, "dependencies");
  await mkdir(dependencies);
  await writeFile(join(dependencies, "local.txt"), "usable");
  for (let offset = 0; offset < 2050; offset += 50) {
    await Promise.all(Array.from({ length: 50 }, (_, index) => link(outside,
      join(dependencies, `package-file-${offset + index}-with-a-long-fixture-name.txt`))));
  }
  const result = await bash({ timeoutMs: 120_000,
    command: "set -eu; test ! -s dependencies/package-file-0-with-a-long-fixture-name.txt; test ! -s dependencies/package-file-2049-with-a-long-fixture-name.txt; cat dependencies/local.txt; test -x /usr/bin/git" }, { workspace });
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(result.stdout, "usable");
  assert.equal(await readFile(outside, "utf8"), "outside");
});

test("every protected entry in a directory larger than one stat batch is masked", async (t) => {
  const { workspace } = await setup(t);
  const many = join(workspace, "many");
  await mkdir(many);
  await mkdir(join(many, "secret-dir"));
  await writeFile(join(many, "secret-dir", "nested"), "nested");
  // 300 entries force several batches of concurrent lstat calls.
  await Promise.all(Array.from({ length: 300 }, (_, index) => writeFile(join(many, `secret-${index}.txt`), "secret")));
  const args = await linuxSandboxArgs({
    workspace, cwd: workspace, mode: "workspace-write", network: "blocked",
    denyRules: denyRules(workspace, [join(many, "secret-dir"), ...Array.from({ length: 300 }, (_, index) => join(many, `secret-${index}.txt`))]),
  });
  const masked = args.filter((value, index) => value === "--ro-bind" && args[index + 1] === "/dev/null" &&
    /^\/workspace\/many\/secret-\d+\.txt$/.test(args[index + 2] ?? ""));
  assert.equal(masked.length, 300);
  assert.ok(args.join(" ").includes(`--tmpfs /workspace/many/secret-dir --remount-ro /workspace/many/secret-dir`));
});

test("Bubblewrap masks protected files and aliases and only writes to the configured project", async (t) => {
  const { temp, workspace } = await setup(t);
  const external = join(temp, "outside.txt");
  await writeFile(external, "host private");
  await writeFile(join(workspace, ".env"), "credential");
  await writeFile(join(workspace, ".env.local"), "local credential");
  await writeFile(join(workspace, ".env.example"), "example only");
  await writeFile(join(workspace, "custom.conf"), "custom private");
  await mkdir(join(workspace, ".ssh"));
  await writeFile(join(workspace, ".ssh/id"), "ssh private");
  await symlink(external, join(workspace, "link"));
  await link(external, join(workspace, "hardlink"));
  await link(join(workspace, ".env"), join(workspace, "alias"));
  const sandbox = new SandboxManager("workspace-write", ["custom.conf"], workspace);
  assert.throws(() => sandbox.validatePath(join(workspace, "hardlink")), /multiply linked/);
  const diagnostic = await sandbox.diagnose();
  assert.equal(diagnostic.status, "available", diagnostic.detail);
  const result = await bash({ command: `
    set -eu
    for secret in .env .env.local .ssh/id custom.conf link hardlink alias ${quote(external)}; do
      test -z "$(cat "$secret" 2>/dev/null || true)"
    done
    test "$(cat .env.example)" = 'example only'
    test ! -e /etc/shadow
    test "$HOME" = /tmp/penguin-home
    test -z "${"$"}{PENGUIN_TEST_SECRET-}"
    printf permitted > visible.txt
    if (printf changed > .env) 2>/dev/null; then exit 31; fi
  ` }, { workspace, sandbox, env: { PENGUIN_TEST_SECRET: "do not inherit" } });
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(result.isolation, "bubblewrap-required");
  assert.equal(await readFile(external, "utf8"), "host private");
  assert.equal(await readFile(join(workspace, ".env"), "utf8"), "credential");
  assert.equal(await readFile(join(workspace, "visible.txt"), "utf8"), "permitted");

  const readOnly = new SandboxManager("read-only", [], workspace);
  const check = await bash({ command: "set -eu; cat visible.txt; if (echo blocked >> visible.txt) 2>/dev/null; then exit 32; fi; touch /tmp/ephemeral" },
    { workspace, sandbox: readOnly });
  assert.equal(check.exitCode, 0, check.stderr);
  assert.equal(check.stdout, "permitted");
  assert.equal(await readFile(join(workspace, "visible.txt"), "utf8"), "permitted");
});

test("namespace and seccomp restrictions apply to children and block host loopback unless explicitly enabled", async (t) => {
  const { workspace } = await setup(t);
  const service = createServer((socket) => socket.end("local fixture"));
  service.listen(0, "127.0.0.1");
  await once(service, "listening");
  t.after(() => new Promise((resolve) => service.close(resolve)));
  const { port } = service.address();
  const script = [
    "import errno, os, socket",
    "try:",
    "    socket.socket(socket.AF_UNIX)",
    "    raise AssertionError('unix sockets must be denied')",
    "except OSError as error:",
    "    assert error.errno == errno.EPERM, error",
    "try:",
    `    client = socket.create_connection(('127.0.0.1', ${port}), 2)`,
    "    print(client.recv(100).decode())",
    "except OSError:",
    "    print('host loopback unreachable')",
  ].join("\n");
  const command = `readlink /proc/self/ns/pid; readlink /proc/self/ns/net; grep -E '^(CapEff|NoNewPrivs|Seccomp):' /proc/self/status; python3 -c ${quote(script)}`;
  const blocked = await bash({ command }, { workspace });
  assert.equal(blocked.exitCode, 0, blocked.stderr);
  const [pid, net] = blocked.stdout.split("\n");
  assert.notEqual(pid, await readlink("/proc/self/ns/pid"));
  assert.notEqual(net, await readlink("/proc/self/ns/net"));
  assert.match(blocked.stdout, /CapEff:\s+0+\nNoNewPrivs:\s+1\nSeccomp:\s+2/);
  assert.match(blocked.stdout, /host loopback unreachable/);
  const host = new SandboxManager("workspace-write", [], workspace, [], "host");
  const allowed = await bash({ command }, { workspace, sandbox: host });
  assert.equal(allowed.exitCode, 0, allowed.stderr);
  assert.equal(allowed.stdout.split("\n")[1], await readlink("/proc/self/ns/net"));
  assert.match(allowed.stdout, /local fixture/);
});

test("sandbox setup fails closed and explicit host mode is visible", async (t) => {
  const { workspace } = await setup(t);
  await symlink(homedir(), join(workspace, ".ssh"));
  const sandbox = new SandboxManager("workspace-write", [], workspace);
  assert.equal((await sandbox.diagnose()).status, "blocked");
  await assert.rejects(bash({ command: "touch unexpected" }, { workspace, sandbox }), /Sandbox setup failed.*protected workspace path/i);
  await assert.rejects(readFile(join(workspace, "unexpected")), { code: "ENOENT" });
  const off = new SandboxManager("off", [], workspace);
  const host = await bash({ command: "pwd" }, { workspace, sandbox: off });
  assert.equal(host.isolation, "off");
  assert.equal(host.stdout.trim(), workspace);
});

test("configured shell hooks execute within the same OS sandbox", async (t) => {
  const { temp, workspace } = await setup(t);
  const target = join(temp, "hook-private.txt");
  await writeFile(target, "outside hook");
  const hooks = new HookManager({ workspace, sandbox: new SandboxManager("workspace-write", [], workspace) });
  await hooks.loadHooks([{ event: "pre_tool",
    command: `test ! -e ${quote(target)} && test "$PWD" = /workspace && printf '%s' '{"allowed":false,"error":"blocked by sandboxed hook"}'`,
  }]);
  assert.equal((await hooks.run("pre_tool", { toolName: "bash" })).error, "blocked by sandboxed hook");
});

test("explicit runtime grants expose only a user-local executable to Bash and hooks", async (t) => {
  const { temp, workspace } = await setup(t);
  const bin = join(temp, "profile/.local/bin");
  const executable = join(bin, "penguin-user-tool");
  await mkdir(bin, { recursive: true });
  await writeFile(executable, "#!/bin/sh\nprintf user-local-tool\n", { mode: 0o755 });
  const ungranted = await bash({ command: "penguin-user-tool" }, { workspace });
  assert.notEqual(ungranted.exitCode, 0);
  assert.match(ungranted.stderr, /not found|No such file/);

  const sandbox = new SandboxManager("workspace-write", [], workspace, [], "blocked", undefined, false, [executable]);
  const granted = await bash({ command: "penguin-user-tool" }, { workspace, sandbox });
  assert.equal(granted.exitCode, 0, granted.stderr);
  assert.equal(granted.stdout, "user-local-tool");

  const hooks = new HookManager({ workspace, sandbox });
  await hooks.loadHooks([{ event: "pre_tool", command: "penguin-user-tool" }]);
  assert.equal((await hooks.run("pre_tool", { toolName: "bash" })).allowed, true);
});

test("sandbox pins workspace and external roots across launch and rejects redirected read grants", async t => {
  const temp = await mkdtemp(join(tmpdir(), "penguin-pinned-roots-"));
  const workspace = join(temp, "project");
  const shared = join(temp, "shared");
  await Promise.all([mkdir(workspace), mkdir(shared)]);
  const handles = [];
  t.after(async () => {
    await Promise.all(handles.map(handle => handle.close()));
    await rm(temp, { recursive: true, force: true });
  });
  const options = { workspace, cwd: workspace, mode: "workspace-write", network: "blocked", readPaths: [shared], denyRules: denyRules(workspace) };
  const args = await linuxSandboxArgs(options, handles);
  assert.match(args.join(" "), /--ro-bind-fd 6 .*--bind-fd 7 \/workspace/);
  const original = await fs.stat(shared);
  await fs.rename(shared, join(temp, "old"));
  await symlink(workspace, shared);
  assert.equal((await handles[0].stat()).ino, original.ino);
  await assert.rejects(linuxSandboxArgs(options), /Unsafe sandbox mount/);
  const old = join(temp, "old");
  await symlink(workspace, join(old, "denied"));
  await assert.rejects(linuxSandboxArgs({ ...options, readPaths: [old], denyPaths: [join(old, "denied")] }), /symlink/);
});

test("plugin read roots mount cleanly even when readPaths covers an ancestor of stateDirectory", async (t) => {
  const root = await fs.realpath(await mkdtemp(join(tmpdir(), "penguin-plugin-readroot-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, "project");
  const stateDir = join(root, "state");
  const pluginDir = join(stateDir, "plugins", "demo");
  await mkdir(workspace, { recursive: true });
  await mkdir(pluginDir, { recursive: true });
  await writeFile(join(stateDir, "registry.json"), '{"version":1}');
  await writeFile(join(pluginDir, "SKILL.md"), "plugin content");

  const sandbox = new SandboxManager("workspace-write", [], workspace, [], "blocked", stateDir, false, [], [root], undefined, [pluginDir]);
  const args = await linuxSandboxArgs({
    workspace, cwd: workspace, mode: "workspace-write", network: "blocked",
    readPaths: sandbox.readPaths, denyPaths: sandbox.policy.denyPaths, pluginReadRoots: sandbox.policy.pluginReadRoots,
    denyRules: sandbox.denyRules,
  });
  const tmpfsIndex = args.findIndex((value, index) => value === "--tmpfs" && args[index + 1] === stateDir);
  const pluginMountIndex = args.findIndex((value, index) => (value === "--ro-bind" || value === "--ro-bind-fd") && args[index + 2] === pluginDir);
  const remountIndex = args.findIndex((value, index) => value === "--remount-ro" && args[index + 1] === stateDir);
  assert.ok(tmpfsIndex >= 0, "state directory is masked with a tmpfs");
  assert.ok(pluginMountIndex > tmpfsIndex, "plugin dir mounts onto the masked state directory");
  assert.ok(remountIndex > pluginMountIndex, "state directory --remount-ro is deferred until after plugin mounts");

  const diagnostic = await sandbox.diagnose();
  if (diagnostic.status !== "available") return t.skip(`Bubblewrap unavailable: ${diagnostic.detail}`);
  const result = await bash({
    command: `cat '${join(pluginDir, "SKILL.md")}' && test ! -e '${join(stateDir, "registry.json")}' && (touch '${join(stateDir, "probe")}' 2>/dev/null && echo writable || echo ro)`,
  }, { workspace, sandbox });
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(result.stdout.trim(), "plugin contentro");
});

/** An active plugin below a masked state directory, and a way to run one of its files as an MCP server would. */
async function pluginSandbox(t, files, readRoots = () => []) {
  const root = await fs.realpath(await mkdtemp(join(tmpdir(), "penguin-plugin-exec-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, "project");
  const state = join(root, "state");
  const plugin = join(state, "plugins", "demo");
  await mkdir(workspace);
  await mkdir(join(plugin, "bin"), { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    await mkdir(join(plugin, name, ".."), { recursive: true });
    await writeFile(join(plugin, name), content, { mode: 0o755 });
  }
  await writeFile(join(state, "registry.json"), "{}");
  const tool = join(root, "penguin-granted-tool");
  await writeFile(tool, "#!/bin/sh\necho granted\n", { mode: 0o755 });
  const sandbox = new SandboxManager("workspace-write", [], workspace, [], "blocked", state, true, [tool], readRoots(root), undefined, [plugin]);
  const diagnostic = await new SandboxManager("workspace-write", [], workspace).diagnose();
  const run = async (command, args = []) => {
    const { child } = await sandbox.executeMcp(command, args, undefined, { PATH: "/usr/bin:/bin" }, { PLUGIN_ROOT: plugin });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.stdin.end("ping\n");
    const [code] = await once(child, "close");
    return { code, stdout, stderr };
  };
  return { root, workspace, state, plugin, tool, run, unavailable: diagnostic.status !== "available" && diagnostic.detail };
}

const SERVE = [
  "#!/bin/sh", "read line", 'echo "reply $line"',
  '(echo x > "$0") 2>/dev/null && echo writable || echo readonly',
  'touch "$PLUGIN_ROOT/new" 2>/dev/null && echo writable || echo readonly',
  'test -e "$PLUGIN_ROOT/../../registry.json" && echo visible || echo hidden',
  "penguin-granted-tool", "for fd in /proc/self/fd/*; do case $(readlink $fd) in /*state*) echo leaked;; esac; done", "",
].join("\n");
const SERVED = "reply ping\nreadonly\nreadonly\nhidden\ngranted\n";

test("a bundled plugin executable runs from its read-only plugin root next to other granted runtimes", async (t) => {
  const { plugin, run, unavailable } = await pluginSandbox(t, { "bin/serve": SERVE });
  if (unavailable) return t.skip(`Bubblewrap unavailable: ${unavailable}`);
  assert.deepEqual(await run(join(plugin, "bin", "serve")), { code: 0, stdout: SERVED, stderr: "" });
});

test("a granted executable below a configured read root runs", async (t) => {
  const { plugin, run, unavailable } = await pluginSandbox(t, { "bin/serve": SERVE }, (root) => [root]);
  if (unavailable) return t.skip(`Bubblewrap unavailable: ${unavailable}`);
  assert.deepEqual(await run(join(plugin, "bin", "serve")), { code: 0, stdout: SERVED, stderr: "" });
});

test("plugin executables stay behind the plugin mount: no extra mounts, masks kept, outer packages ignored", async (t) => {
  const { root, workspace, plugin, run, unavailable } = await pluginSandbox(t, {
    "bin/serve": SERVE, "bin/linked": SERVE, "server.js": "", "package.json": '{"name":"demo"}',
  });
  // A package.json above the plugin must not turn its parent folders into a runtime package.
  await writeFile(join(root, "package.json"), '{"name":"outer"}');
  await link(join(plugin, "bin", "linked"), join(root, "outside-link"));
  const { policy } = new SandboxManager("workspace-write", [], workspace, [], "blocked", join(root, "state"), true, [], [], undefined, [plugin]);
  const visibility = (command, args) => resolveRuntimeVisibility([], policy, { PATH: "/usr/bin:/bin" }, workspace, command, args);
  assert.deepEqual((await visibility(join(plugin, "bin", "serve"))).mounts, []);
  await rm(join(plugin, "package.json"));
  const bare = await visibility(join(plugin, "bin", "serve"));
  assert.deepEqual([bare.mounts, bare.links, bare.command], [[], [], join(plugin, "bin", "serve")]);
  // Files outside an active plugin root are still mounted one by one.
  await rm(join(root, "package.json"));
  assert.deepEqual((await visibility(join(root, "penguin-granted-tool"))).mounts.map(({ destination }) => destination),
    [join(root, "penguin-granted-tool")]);
  if (unavailable) return t.skip(`Bubblewrap unavailable: ${unavailable}`);
  const linked = await run(join(plugin, "bin", "linked"));
  assert.notEqual(linked.code, 0);
  assert.equal(linked.stdout, "", "a multiply linked plugin file stays masked");
});
