import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { TerminalManager, terminalEnvironment } from "../../src/desktop/terminals.ts";

const until = async (check, ms = 10_000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.fail("timed out");
};

test("the terminal environment hides Penguin's own variables", () => {
  const env = terminalEnvironment({ PATH: "/usr/bin", ELECTRON_RUN_AS_NODE: "1", PENGUIN_DESKTOP_TOKEN: "x", NODE_OPTIONS: "--inspect",
    HOME: "/home/u", TERM: "dumb" });
  assert.deepEqual(env, { PATH: "/usr/bin", HOME: "/home/u", TERM: "xterm-256color", COLORTERM: "truecolor", TERM_PROGRAM: "CodePenguin" });
});

test("a terminal runs the user's shell in the folder, replays output and closes", { timeout: 30_000 }, async (t) => {
  const folder = await realpath(await mkdtemp(join(tmpdir(), "penguin-terminal-")));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const manager = new TerminalManager({ env: { ...process.env, SHELL: "/bin/sh", ELECTRON_RUN_AS_NODE: "1" } });
  t.after(() => manager.closeAll());
  await assert.rejects(manager.create({ projectId: "p", sessionId: null, cwd: folder, cols: 1, rows: 24 }), (error) => error.code === "invalid_parameter");
  await assert.rejects(manager.create({ projectId: "p", sessionId: null, cwd: join(folder, "gone"), cols: 80, rows: 24 }),
    (error) => error.code === "workspace_changed");
  const info = await manager.create({ projectId: "p", sessionId: "chat-1", cwd: folder, cols: 80, rows: 24 });
  assert.equal(info.shell, "/bin/sh");
  assert.deepEqual(manager.list("p").map(({ id }) => id), [info.id]);
  assert.deepEqual(manager.list("other"), []);

  const events = [];
  manager.attach(info.id, (event) => events.push(event));
  manager.input(info.id, "pwd > where.txt; echo \"E=$ELECTRON_RUN_AS_NODE T=$TERM\"; echo done-$((40+2))\n");
  await until(() => events.some((event) => event.type === "output" && /done-42/.test(event.data)));
  assert.equal((await readFile(join(folder, "where.txt"), "utf8")).trim(), folder);
  const output = events.filter(({ type }) => type === "output").map(({ data }) => data).join("");
  assert.match(output, /E= T=xterm-256color/);

  // A second follower gets the replay and replaces the first.
  const second = [];
  manager.attach(info.id, (event) => second.push(event));
  assert.equal(events.at(-1).type, "replaced");
  assert.equal(second[0].type, "replay");
  assert.match(second[0].data, /done-42/);

  manager.resize(info.id, 100, 30);
  assert.throws(() => manager.input(info.id, "x".repeat(70 * 1024)), (error) => error.code === "invalid_parameter");
  manager.input(info.id, "exit 3\n");
  await until(() => second.some((event) => event.type === "exit"));
  assert.equal(second.find(({ type }) => type === "exit").exitCode, 3);
  manager.close(info.id);
  assert.throws(() => manager.input(info.id, "x"), (error) => error.code === "not_found");
});

test("without node-pty the terminal reports that it is unavailable", async (t) => {
  const folder = await realpath(await mkdtemp(join(tmpdir(), "penguin-terminal-")));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const manager = new TerminalManager({ loadPty: async () => undefined });
  await assert.rejects(manager.create({ projectId: "p", sessionId: null, cwd: folder, cols: 80, rows: 24 }),
    (error) => error.code === "terminal_unavailable" && error.status === 503);
});

test("at most eight terminals are open", async (t) => {
  const folder = await realpath(await mkdtemp(join(tmpdir(), "penguin-terminal-")));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const fake = () => ({ pid: 999999, onData: () => ({ dispose() {} }), onExit: () => ({ dispose() {} }), write() {}, resize() {}, kill() {} });
  const manager = new TerminalManager({ loadPty: async () => fake });
  for (let index = 0; index < 8; index++) await manager.create({ projectId: "p", sessionId: null, cwd: folder, cols: 80, rows: 24 });
  await assert.rejects(manager.create({ projectId: "p", sessionId: null, cwd: folder, cols: 80, rows: 24 }), (error) => error.code === "too_many_terminals");
  manager.close(manager.list("p")[0].id);
  await manager.create({ projectId: "p", sessionId: null, cwd: folder, cols: 80, rows: 24 });
  await writeFile(join(folder, "ok"), "");
});

test("closing a terminal tells its follower and ends the running foreground job", { timeout: 30_000 }, async (t) => {
  const folder = await realpath(await mkdtemp(join(tmpdir(), "penguin-terminal-")));
  t.after(() => rm(folder, { recursive: true, force: true }));
  for (const shell of ["/bin/sh", "/bin/bash"]) {
    const manager = new TerminalManager({ env: { ...process.env, SHELL: shell, HOME: folder } });
    t.after(() => manager.closeAll());
    const { id } = await manager.create({ projectId: "p", sessionId: null, cwd: folder, cols: 80, rows: 24 });
    const events = [];
    manager.attach(id, (event) => events.push(event));
    await rm(join(folder, "pid"), { force: true });
    // The job has its own process group, so it is not signalled directly.
    manager.input(id, "sh -c 'echo $$ > pid; exec sleep 300'\n");
    let pid;
    await until(async () => (pid = Number(await readFile(join(folder, "pid"), "utf8").catch(() => ""))) > 0);
    manager.close(id);
    assert.equal(events.at(-1).type, "closed");
    await until(() => { try { process.kill(pid, 0); return false; } catch { return true; } });
    assert.throws(() => manager.info(id), (error) => error.code === "not_found");
  }
});
