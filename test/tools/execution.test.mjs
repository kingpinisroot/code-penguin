import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { executeTool, TOOL_REGISTRY } from "../../src/tools/index.ts";

async function workspace() {
  const dir = await mkdtemp(join(tmpdir(), "penguin-tool-exec-"));
  return {
    dir,
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
}

test("registry exposes the supported tools with executable schemas", () => {
  const expected = [
    "bash",
    "readFile",
    "writeFile",
    "glob",
    "grep",
    "listFiles",
    "editFile",
    "applyPatch",
  ];
  for (const name of expected) {
    const spec = TOOL_REGISTRY.get(name);
    assert.ok(spec, `missing tool ${name}`);
    assert.equal(spec.name, name);
    assert.equal(typeof spec.description, "string");
    assert.equal(spec.inputSchema.type, "object");
    assert.ok(spec.inputSchema.properties);
  }
  assert.deepEqual(TOOL_REGISTRY.get("bash").inputSchema.required, ["command"]);
});

test("executeTool dispatches files inside the workspace context", async () => {
  const ws = await workspace();
  try {
    await executeTool(
      "writeFile",
      { path: "src/hello.txt", content: "first\nsecond\nthird\n" },
      { workspace: ws.dir },
    );
    const result = await executeTool(
      "readFile",
      { path: "src/hello.txt", offset: 2, limit: 1 },
      { workspace: ws.dir },
    );
    assert.equal(result.content, "second");

    const edited = await executeTool(
      "editFile",
      { path: "src/hello.txt", oldString: "third", newString: "last" },
      { workspace: ws.dir },
    );
    assert.equal(edited.replacements, 1);
    assert.match(await readFile(join(ws.dir, "src/hello.txt"), "utf8"), /last/);
  } finally {
    await ws.cleanup();
  }
});

test("executeTool rejects unknown tools and malformed arguments", async () => {
  await assert.rejects(executeTool("nope", {}), /Unknown tool: nope/);
  await assert.rejects(executeTool("bash", { command: "" }), /command must be a non-empty string/);
});

test("read-only context blocks mutations but permits reads", async () => {
  const ws = await workspace();
  try {
    await writeFile(join(ws.dir, "existing.txt"), "safe\n");
    const read = await executeTool(
      "readFile",
      { path: "existing.txt" },
      { workspace: ws.dir, readOnly: true },
    );
    assert.match(read.content, /safe/);
    await assert.rejects(
      executeTool(
        "writeFile",
        { path: "new.txt", content: "blocked" },
        { workspace: ws.dir, readOnly: true },
      ),
      /read-only context/,
    );
    await assert.rejects(
      executeTool(
        "editFile",
        { path: "existing.txt", oldString: "safe", newString: "changed" },
        { workspace: ws.dir, readOnly: true },
      ),
      /read-only context/,
    );
  } finally {
    await ws.cleanup();
  }
});

test("bash returns stdout, stderr, and nonzero exit code", async () => {
  const ws = await workspace();
  try {
    const result = await executeTool(
      "bash",
      { command: "printf 'out'; printf 'err' >&2; exit 7" },
      { workspace: ws.dir },
    );
    assert.equal(result.stdout, "out");
    assert.equal(result.stderr, "err");
    assert.equal(result.exitCode, 7);
    assert.equal(result.timedOut, false);
  } finally {
    await ws.cleanup();
  }
});

test("bash cwd is confined to the workspace and env is explicit", async () => {
  const ws = await workspace();
  try {
    await mkdir(join(ws.dir, "sub"));
    const result = await executeTool(
      "bash",
      { command: "printf '%s|%s' \"$PWD\" \"$PENGUIN_TEST_ENV\"", cwd: "sub" },
      { workspace: ws.dir, env: { ...process.env, PENGUIN_TEST_ENV: "yes" } },
    );
    assert.equal(result.exitCode, 0);
    assert.equal(result.stdout, `${join(ws.dir, "sub")}|yes`);
    await assert.rejects(
      executeTool("bash", { command: "pwd", cwd: "../outside" }, { workspace: ws.dir }),
      /outside|escape|workspace/i,
    );
    // An intermediate directory symlink that escapes must not become the shell cwd.
    const outside = await mkdtemp(join(tmpdir(), "penguin-outside-"));
    await symlink(outside, join(ws.dir, "escape"));
    await assert.rejects(
      executeTool("bash", { command: "pwd", cwd: "escape/sub" }, { workspace: ws.dir }),
      /symlink component rejected/i,
    );
    await rm(outside, { recursive: true, force: true });
  } finally {
    await ws.cleanup();
  }
});

test("bash defaults to the workspace cwd", async () => {
  const ws = await workspace();
  try {
    const result = await executeTool("bash", { command: "pwd" }, { workspace: ws.dir });
    assert.equal(result.exitCode, 0);
    assert.equal(await realpath(result.stdout.trim()), await realpath(ws.dir));
  } finally {
    await ws.cleanup();
  }
});

test("bash timeout terminates a long command promptly", async () => {
  const ws = await workspace();
  try {
    const started = Date.now();
    const result = await executeTool(
      "bash",
      { command: "sleep 10", timeoutMs: 100 },
      { workspace: ws.dir },
    );
    assert.equal(result.timedOut, true);
    assert.ok(Date.now() - started < 3000, "timeout should not wait for the command");
  } finally {
    await ws.cleanup();
  }
});

test("bash hard timeout fires even when an escaped child keeps stdout open", async () => {
  const ws = await workspace();
  try {
    const started = Date.now();
    const result = await executeTool(
      "bash",
      { command: "setsid sh -c 'sleep 2' & wait", timeoutMs: 100 },
      { workspace: ws.dir },
    );
    assert.equal(result.timedOut, true);
    assert.ok(
      Date.now() - started < 1800,
      "hard timeout should not wait for an escaped process holding the pipe",
    );
  } finally {
    await ws.cleanup();
  }
});
