// The process group of a runtime CLI (src/runtime/process.ts).
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";

import { claudeTransport } from "../../src/runtime/claude-protocol.ts";
import { runtimeProcess } from "../../src/runtime/process.ts";
import { runtimeRpc } from "../../src/runtime/rpc.ts";

const posix = { skip: process.platform === "win32" };
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function until(check, what, ms = 8000) {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((resolve) => setTimeout(resolve, 20))) {
    const value = await check();
    if (value) return value;
  }
  assert.fail(`${what} within ${ms} ms`);
}

/** A wrapper script that starts the real CLI as a child and does not pass signals on. `body` runs in the real CLI. */
async function wrappedCli(t, body = "") {
  const root = await mkdtemp(join(tmpdir(), "penguin-runtime-process-"));
  const command = join(root, "cli");
  await writeFile(join(root, "real"), `${body}\necho $$ > "${root}/pid"\nwhile :; do sleep 0.1; done\n`);
  await writeFile(command, `#!/bin/sh\n/bin/sh "${root}/real"\nexit $?\n`, { mode: 0o755 });
  const pid = () => until(async () => Number(await readFile(join(root, "pid"), "utf8").catch(() => "")), "the CLI starts");
  t.after(async () => {
    const left = Number(await readFile(join(root, "pid"), "utf8").catch(() => ""));
    if (left && alive(left)) process.kill(left, "SIGKILL");
    await rm(root, { recursive: true, force: true });
  });
  return { root, command, pid };
}

for (const [name, start] of Object.entries({
  "JSON-RPC": (cli) => runtimeRpc({ command: cli.command, args: [], cwd: cli.root }),
  "Claude Code": (cli) => claudeTransport({ command: cli.command, args: [], cwd: cli.root }),
})) {
  test(`stopping a ${name} runtime ends the CLI behind a wrapper script`, posix, async (t) => {
    const polite = await wrappedCli(t);
    const stubborn = await wrappedCli(t, "trap '' TERM");
    const transports = [start(polite), start(stubborn)];
    const [first, second] = [await polite.pid(), await stubborn.pid()];
    for (const transport of transports) transport.stop();
    await until(() => !alive(first), "the CLI ends");
    await until(() => !alive(second), "a CLI that ignores the request ends");
  });
}

test("a CLI ends with the app, also one that is busy", posix, async (t) => {
  const cli = await wrappedCli(t);
  const host = join(cli.root, "host.mjs");
  await writeFile(host, `import { existsSync } from "node:fs";
    import { runtimeRpc } from ${JSON.stringify(new URL("../../src/runtime/rpc.ts", import.meta.url).href)};
    runtimeRpc({ command: ${JSON.stringify(cli.command)}, args: [], cwd: ${JSON.stringify(cli.root)} });
    setInterval(() => { if (existsSync(${JSON.stringify(join(cli.root, "pid"))})) process.exit(130); }, 20);`);
  await assert.rejects(promisify(execFile)(process.execPath, ["--import", import.meta.resolve("tsx"), host]), { code: 130 });
  const pid = await cli.pid();
  await until(() => !alive(pid), "the CLI ends");
});

test("what a CLI leaves behind after ending by itself is not touched", posix, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "penguin-runtime-process-"));
  const command = join(root, "cli");
  await writeFile(command, `#!/bin/sh\nsleep 5 >/dev/null 2>&1 </dev/null &\necho $! > "${root}/pid"\n`, { mode: 0o755 });
  const transport = claudeTransport({ command, args: [], cwd: root });
  await transport.exited;
  transport.stop();
  const pid = Number(await readFile(join(root, "pid"), "utf8"));
  t.after(async () => { if (alive(pid)) process.kill(pid, "SIGKILL"); await rm(root, { recursive: true, force: true }); });
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(alive(pid), true);
});

test("stop cancels its SIGKILL fallback once the CLI exits politely", posix, async (t) => {
  const cli = await wrappedCli(t);
  const proc = runtimeProcess(cli.command, [], { cwd: cli.root, env: { PATH: process.env.PATH ?? "/usr/bin:/bin" } });
  await cli.pid();
  const pid = proc.child.pid;
  const pgid = -pid;
  const calls = [];
  const originalKill = process.kill;
  process.kill = function patchedKill(target, sig) {
    if (target === pgid || target === pid) calls.push([target, sig]);
    return originalKill.call(process, target, sig);
  };
  try {
    proc.stop();
    proc.stop();
    await proc.exited;
    await new Promise((resolve) => setTimeout(resolve, 1700));
  } finally {
    process.kill = originalKill;
  }
  assert.ok(calls.some(([target, sig]) => target === pgid && sig === "SIGTERM"));
  assert.equal(calls.some(([, sig]) => sig === "SIGKILL"), false);
});
