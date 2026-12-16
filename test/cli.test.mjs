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

test("--max-tokens is validated and documented", async () => {
  const { HELP_TEXT } = await import("../dist/penguin.mjs");
  assert.match(HELP_TEXT, /--max-tokens <n>/);
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const home = await mkdtemp(join(tmpdir(), "penguin-max-tokens-"));
  try {
    for (const value of ["0", "12abc", "1000001", "1.5"]) {
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const code = await main({ argv: ["run", "--no-session", "--no-tty", "--cwd", home, "--max-tokens", value, "hello"],
        stdout, stderr, cwd: home, env: { PENGUIN_HOME: home, HOME: home }, penguinHome: home });
      assert.equal(code, 1);
      assert.match(stderr.read()?.toString() ?? "", /--max-tokens must be an integer between 1 and 1000000/);
    }
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("a native answer bounded for storage stays complete live; an unbounded one is sent as saved", async () => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { loadSession } = await import("../src/sessions/index.ts");
  const home = await mkdtemp(join(tmpdir(), "penguin-live-answer-"));
  try {
    for (const content of ["a".repeat(80 * 1024), "short answer"]) {
      const provider = { id: "fixture", chat: async () => ({ content, reasoning: "Thinking", toolCalls: [], finishReason: "stop" }) };
      const live = [];
      let sessionId;
      const code = await main({
        argv: ["run", "--json", `--cwd=${home}`, "--permission-mode=bypass", "--", "hello"],
        stdout: new PassThrough(), stderr: new PassThrough(), cwd: home, env: { HOME: home }, penguinHome: home,
        desktop: { providerTarget: { id: "openai-compatible", model: "fixture", resolve: async () => ({ provider, model: "fixture" }) },
          onSession: (id) => { sessionId = id; }, onMessage: (message) => live.push(message) },
      });
      assert.equal(code, 0);
      const answer = live.find(({ event }) => event.type === "assistant");
      assert.equal(answer.event.content, content);
      assert.equal(answer.event.reasoning, "Thinking");
      const session = await loadSession({ id: sessionId, penguinHome: home });
      const saved = session.events.find(({ type }) => type === "assistant");
      if (content.length > 64 * 1024) {
        assert.match(saved.content, /response truncated to fit the session event limit\]$/);
        assert.equal(saved.reasoning, "Thinking");
      } else {
        assert.deepEqual(saved, JSON.parse(JSON.stringify(answer.event)));
      }
    }
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("--max-turns is validated, documented and applies no default 50-turn cap", async () => {
  const { HELP_TEXT } = await import("../dist/penguin.mjs");
  assert.match(HELP_TEXT, /--max-turns <n>\s+Maximum model requests per run \(1-500; default: unlimited\)/);
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const home = await mkdtemp(join(tmpdir(), "penguin-max-turns-"));
  try {
    let turns = 0;
    const provider = { id: "fixture", async chat() {
      turns++;
      if (turns >= 52) return { content: "done", toolCalls: [], finishReason: "stop" };
      // Alternating arguments: this checks the turn cap, not the identical-failure (doom-loop) guard.
      return { content: "", toolCalls: [{ id: `call-${turns}`, name: "listFiles", args: { path: turns % 2 ? "." : "./" } }], finishReason: "tool_calls" };
    } };
    const desktop = { providerTarget: { id: "openai-compatible", model: "fixture", resolve: async () => ({ provider, model: "fixture" }) } };
    for (const value of ["0", "501", "12abc", "1.5"]) {
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const code = await main({ argv: ["run", "--no-session", "--no-tty", "--cwd", home, "--max-turns", value, "hello"],
        stdout, stderr, cwd: home, env: { PENGUIN_HOME: home, HOME: home }, penguinHome: home, desktop });
      assert.equal(code, 1, value);
      assert.match(stderr.read()?.toString() ?? "", /--max-turns must be an integer between 1 and 500/);
    }
    {
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const code = await main({ argv: ["run", "--no-session", "--no-tty", "--cwd", home, "--max-turns", "--yes", "hello"],
        stdout, stderr, cwd: home, env: { PENGUIN_HOME: home, HOME: home }, penguinHome: home, desktop });
      assert.equal(code, 1);
      assert.match(stderr.read()?.toString() ?? "", /--max-turns must be an integer between 1 and 500/);
    }

    const stdout = new PassThrough();
    const code = await main({
      argv: ["run", "--json", `--cwd=${home}`, "--permission-mode=bypass", "--no-session", "--", "go"],
      stdout, stderr: new PassThrough(), cwd: home, env: { PENGUIN_HOME: home, HOME: home }, penguinHome: home,
      desktop,
    });
    assert.equal(code, 0);
    assert.equal(turns, 52);
    const lines = stdout.read().toString().trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
    const result = lines.findLast(({ type }) => type === "result");
    assert.equal(result.success, true);
    assert.equal(result.stopReason, "complete");
    assert.equal(result.content, "done");
    assert.equal(result.turns, 52);
    assert.deepEqual(result.turnLimit, { segmentTurns: 0, maxTurns: 0, autoContinued: 0, autoContinueLimit: 0, reached: false, skippedToolCalls: 0 });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
