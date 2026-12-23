import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { killableEnv } from "../fixtures/childProcess.mjs";

test("browser launch keeps the token out of argv and removes the private handoff after authentication", { timeout: 8000 }, async (t) => {
  const temp = await mkdtemp(join(tmpdir(), "penguin-browser-test-"));
  const observed = join(temp, "observed.json");
  const launcher = fileURLToPath(new URL("../../bin/penguin-desktop.js", import.meta.url));
  await writeFile(join(temp, "chromium"), `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const { fileURLToPath } = require("node:url");
(async () => {
  try {
    const argv = process.argv.slice(2);
    const file = fileURLToPath(argv[0].slice("--app=".length));
    const fileMode = fs.statSync(file).mode & 0o777;
    const dirMode = fs.statSync(path.dirname(file)).mode & 0o777;
    const url = new URL(fs.readFileSync(file, "utf8").match(/url=(http:[^"]+)/)[1]);
    const response = await fetch(url.origin + "/api/bootstrap", {
      headers: { "X-Penguin-Token": url.hash.slice(1) },
    });
    fs.writeFileSync(process.env.PENGUIN_OBSERVED, JSON.stringify({
      argv, file, fileMode, dirMode, status: response.status, tokenInArgv: argv.join(" ").includes(url.hash.slice(1)),
    }));
  } catch (error) {
    fs.writeFileSync(process.env.PENGUIN_OBSERVED, JSON.stringify({ error: error.message }));
    process.exitCode = 1;
  }
})();
`, { mode: 0o700 });
  const child = spawn(process.execPath, [launcher, "--cwd", temp], {
    stdio: ["ignore", "pipe", "pipe"],
    // The launcher is stopped by a signal, and so is the browser it starts.
    env: { ...killableEnv(), PATH: `${temp}:${process.env.PATH}`, TMPDIR: temp,
      PENGUIN_HOME: join(temp, "state"), PENGUIN_OBSERVED: observed },
  });
  const exited = once(child, "exit");
  t.after(async () => {
    child.kill();
    await exited;
    await rm(temp, { recursive: true, force: true });
  });
  let stdout = "";
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  let result;
  while (!result) {
    const raw = await readFile(observed, "utf8").catch((error) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (raw) result = JSON.parse(raw);
    else await delay(25, undefined, { signal: t.signal });
  }
  assert.equal(result.error, undefined);
  assert.match(result.argv[0], /^--app=file:\/\//);
  assert.equal(result.tokenInArgv, false);
  assert.equal(result.fileMode, 0o600);
  assert.equal(result.dirMode, 0o700);
  assert.equal(result.status, 200);
  assert.doesNotMatch(stdout, /#[a-f0-9]{64}/);
  await assert.rejects(stat(result.file), { code: "ENOENT" });
});
