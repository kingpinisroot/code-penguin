import test from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { readFile } from "node:fs/promises";

const { parseArgs, main } = await import("../dist/penguin.mjs");

test("parseArgs parses command, flags and positionals", () => {
  assert.deepEqual(parseArgs(["run", "--model", "x", "prompt text"]), {
    command: "run",
    args: ["prompt text"],
    flags: { model: "x" },
  });
});

test("main --version returns 0 and prints the version", async () => {
  const stdout = new PassThrough();
  const code = await main({ argv: ["--version"], stdout });
  assert.equal(code, 0);
  const { version } = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  const lock = JSON.parse(await readFile(new URL("../package-lock.json", import.meta.url), "utf8"));
  assert.equal(stdout.read().toString().trim(), `penguin version ${version}`);
  assert.equal(lock.version, version);
  assert.equal(lock.packages[""].version, version);
});

test("main bogus returns 1 and writes the error to stderr", async () => {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const code = await main({ argv: ["bogus"], stdout, stderr });
  assert.equal(code, 1);
  assert.match(stderr.read().toString(), /unknown command: bogus/);
});
