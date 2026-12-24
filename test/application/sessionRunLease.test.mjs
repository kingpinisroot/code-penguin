import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { killableEnv } from "../fixtures/childProcess.mjs";
import { claimSessionRun, sessionRunOwner } from "../../src/application/sessionRunLease.ts";

const DAMAGED = { empty: "", "half written": '{"runId":"run-1","pi', zeros: "\0\0\0\0", null: "null", "no owner": "{}", list: "[]" };

async function openHome(t) {
  const home = await mkdtemp(join(tmpdir(), "penguin-lease-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await mkdir(join(home, "runs"));
  return home;
}

/** Writes a lease file last changed `age` milliseconds ago. */
async function writeLease(home, id, content, age) {
  const file = join(home, "runs", `${id}.json`);
  await writeFile(file, content);
  const time = new Date(Date.now() - age);
  await utimes(file, time, time);
  return file;
}

test("a damaged lease blocks its chat for no longer than a short grace period", async (t) => {
  const home = await openHome(t);
  await Promise.all(Object.entries(DAMAGED).flatMap(([name, content], index) => [0, 60_000].map(async (age) => {
    const id = `chat-${index}-${age}`;
    const file = await writeLease(home, id, content, age);
    assert.equal(await sessionRunOwner(home, id), undefined, `${name}, ${age} ms old`);
    const lease = await claimSessionRun(home, id, "next");
    assert.equal(lease.acquired, true, `${name}, ${age} ms old`);
    assert.equal(JSON.parse(await readFile(file, "utf8")).runId, "next");
    assert.deepEqual(await claimSessionRun(home, id, "other"), { acquired: false, runId: "next" });
    await lease.release();
  })));
  assert.deepEqual(await readdir(join(home, "runs")), []);
});

test("a lease whose file was damaged meanwhile is still released", async (t) => {
  const home = await openHome(t);
  const lease = await claimSessionRun(home, "chat", "run-1");
  await writeLease(home, "chat", "", 0);
  await lease.release();
  assert.deepEqual(await readdir(join(home, "runs")), []);
});

test("a lease that completes within the grace period keeps its owner", async (t) => {
  const home = await openHome(t);
  await writeLease(home, "chat", '{"runId":"wri', 0);
  const claim = claimSessionRun(home, "chat", "other");
  setTimeout(() => void writeFile(join(home, "runs", "chat.json"), JSON.stringify({ runId: "writer", pid: process.pid })), 100);
  assert.deepEqual(await claim, { acquired: false, runId: "writer" });
});

test("two processes that reclaim the same damaged lease at once never both get it", { timeout: 30_000 }, async (t) => {
  const home = await openHome(t);
  const rounds = 40;
  const contents = Object.values(DAMAGED);
  // Old enough to be reclaimed at once, except for the last two.
  for (let round = 0; round < rounds; round++) await writeLease(home, `chat-${round}`, contents[round % contents.length], round < rounds - 2 ? 60_000 : -5_000);
  const worker = `
    import { claimSessionRun } from ${JSON.stringify(new URL("../../src/application/sessionRunLease.ts", import.meta.url).href)};
    const [home, name, rounds] = process.argv.slice(1);
    const say = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
    process.stdin.on("end", () => process.exit(0));
    process.stdin.once("data", async (start) => {
      const results = [];
      for (let round = 0; round < Number(rounds); round++) {
        // Both processes reach every round in the same millisecond, and keep what they win.
        const at = Number(start) + round * 50;
        if (at > Date.now()) await new Promise((resolve) => setTimeout(resolve, Math.max(0, at - Date.now() - 2)));
        while (Date.now() < at);
        const lease = await claimSessionRun(home, "chat-" + round, name + "-" + round);
        results.push(lease.acquired ? true : lease.runId);
      }
      say(results);
    });
    say("ready");
  `;
  const names = ["one", "two"];
  const workers = names.map((name) => {
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", worker, home, name, String(rounds)],
      { env: killableEnv(), stdio: ["pipe", "pipe", "inherit"] });
    t.after(() => child.kill("SIGKILL"));
    const died = once(child, "close").then(([code]) => { throw new Error(`worker ${name} ended with ${code}`); });
    died.catch(() => {});
    let buffer = "";
    const next = async () => {
      while (!buffer.includes("\n")) buffer += String((await Promise.race([once(child.stdout, "data"), died]))[0]);
      const end = buffer.indexOf("\n");
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      return JSON.parse(line);
    };
    return { child, next };
  });
  await Promise.all(workers.map(({ next }) => next()));
  for (const { child } of workers) child.stdin.write(String(Date.now() + 100));
  const [one, two] = await Promise.all(workers.map(({ next }) => next()));
  for (let round = 0; round < rounds; round++) {
    const winner = one[round] === true ? "one" : "two";
    const [won, lost] = winner === "one" ? [one, two] : [two, one];
    assert.equal(won[round], true, `round ${round} has no owner`);
    assert.equal(lost[round], `${winner}-${round}`, `round ${round} has two owners`);
  }
  for (const { child } of workers) child.stdin.end();
});
