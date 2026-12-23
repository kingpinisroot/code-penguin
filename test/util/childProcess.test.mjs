import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { killableEnv, killableServerEnv, nodeLauncher } from "../fixtures/childProcess.mjs";

const run = promisify(execFile);

test("children that may be killed never write V8 coverage", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "penguin-child-process-"));
  const coverage = join(root, "coverage");
  const previous = process.env.NODE_V8_COVERAGE;
  process.env.NODE_V8_COVERAGE = coverage;
  t.after(async () => {
    if (previous === undefined) delete process.env.NODE_V8_COVERAGE;
    else process.env.NODE_V8_COVERAGE = previous;
    await rm(root, { recursive: true, force: true });
  });
  const script = join(root, "child.mjs");
  await writeFile(script, "process.stdout.write(JSON.stringify([process.env.NODE_V8_COVERAGE ?? null, ...process.argv.slice(2)]));\n");
  const launcher = join(root, "agent");
  await writeFile(launcher, nodeLauncher(script, "--log=a b"), { mode: 0o700 });
  const start = async (command, args, options) => JSON.parse((await run(command, args, options)).stdout);

  assert.deepEqual(await start(process.execPath, [script], { env: killableEnv() }), [null]);
  assert.deepEqual(await start(process.execPath, [script], { env: killableEnv({ PATH: process.env.PATH }) }), [null]);
  assert.deepEqual(await start(process.execPath, [script], { env: { ...process.env, ...killableServerEnv } }), [""]);
  assert.deepEqual(await start(launcher, ["app-server"]), [null, "--log=a b", "app-server"]);
  await assert.rejects(readdir(coverage), { code: "ENOENT" });

  // An ordinary child inherits the variable and writes its file, so the checks above can fail.
  assert.deepEqual(await start(process.execPath, [script]), [coverage]);
  assert.equal((await readdir(coverage)).length, 1);
});
