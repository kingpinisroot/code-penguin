import test from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";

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
  assert.match(stdout.read().toString(), /penguin version 0\.2\.1/);
});

test("main bogus returns 1 and writes the error to stderr", async () => {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const code = await main({ argv: ["bogus"], stdout, stderr });
  assert.equal(code, 1);
  assert.match(stderr.read().toString(), /unknown command: bogus/);
});
