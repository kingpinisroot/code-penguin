// PENGUIN: CLI smoke tests against the built bundle.
import test from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";

const penguin = await import("../dist/penguin.mjs");

test("parseArgs splits command, args and flags", () => {
  const parsed = penguin.parseArgs(["run", "--model", "x", "-p", "--json", "prompt text"]);
  assert.equal(parsed.command, "run");
  assert.deepEqual(parsed.args, ["prompt text"]);
  assert.equal(parsed.flags.model, "x");
  assert.equal(parsed.flags.p, true);
  assert.equal(parsed.flags.json, true);
});

test("parseArgs handles --key=value and --", () => {
  const parsed = penguin.parseArgs(["run", "--max-turns=7", "--", "--weird", "x"]);
  assert.equal(parsed.flags["max-turns"], "7");
  assert.deepEqual(parsed.args, ["--weird", "x"]);
});

async function capture(argv) {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let so = "";
  let se = "";
  stdout.on("data", (d) => (so += d));
  stderr.on("data", (d) => (se += d));
  const code = await penguin.main({ argv, stdout, stderr });
  return { code, so, se };
}

test("main --version prints version and exits 0", async () => {
  const r = await capture(["--version"]);
  assert.equal(r.code, 0);
  assert.match(r.so, /^penguin version \d+\.\d+\.\d+\n$/);
});

test("main help lists commands", async () => {
  const r = await capture(["help"]);
  assert.equal(r.code, 0);
  assert.match(r.so, /penguin run/);
});

test("main stub commands announce not implemented and exit 0", async () => {
  const r = await capture(["doctor"]);
  assert.equal(r.code, 0);
  assert.match(r.so, /not implemented yet/);
});

test("main unknown command errors with exit 1", async () => {
  const r = await capture(["bogus"]);
  assert.equal(r.code, 1);
  assert.match(r.se, /unknown command/);
});
