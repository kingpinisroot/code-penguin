import assert from "node:assert/strict";
import { once } from "node:events";
import { link, mkdir, mkdtemp, readFile, readlink, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SandboxManager } from "../../src/sandbox/manager.ts";
import { bash } from "../../src/tools/bash.ts";
import { HookManager } from "../../src/hooks/manager.ts";

async function setup(t) {
  const temp = await mkdtemp(join(tmpdir(), "penguin-real-sandbox-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const workspace = join(temp, "project");
  await mkdir(workspace);
  return { temp, workspace };
}
const quote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";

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
