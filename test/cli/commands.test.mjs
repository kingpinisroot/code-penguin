import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";

import { testProvider } from "../fixtures/providerServer.mjs";
import { main, parseArgs } from "../../src/cli.ts";
import { loadSession } from "../../src/sessions/index.ts";
import { compactThreadIdle } from "../../src/sessions/threads.ts";

async function invoke(argv, { input = "" } = {}) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  stdin.end(input);
  const code = await main({ argv, stdin, stdout, stderr });
  return {
    code,
    stdout: stdout.read()?.toString() ?? "",
    stderr: stderr.read()?.toString() ?? "",
  };
}

async function workspace(t, withProvider = false) {
  const root = await mkdtemp(join(tmpdir(), "penguin-cli-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const previous = process.env.PENGUIN_HOME;
  process.env.PENGUIN_HOME = join(root, "home");
  t.after(() => {
    if (previous === undefined) delete process.env.PENGUIN_HOME;
    else process.env.PENGUIN_HOME = previous;
  });
  if (withProvider) {
    const originalEndpoint = process.env.PENGUIN_OPENAI_BASE_URL;
    process.env.PENGUIN_OPENAI_BASE_URL = await testProvider(t);
    t.after(() => {
      if (originalEndpoint === undefined) delete process.env.PENGUIN_OPENAI_BASE_URL;
      else process.env.PENGUIN_OPENAI_BASE_URL = originalEndpoint;
    });
  }
  return root;
}

test("parseArgs does not let boolean flags consume prompts and honors --", () => {
  assert.deepEqual(parseArgs(["run", "--yes", "fix the bug"]), {
    command: "run",
    args: ["fix the bug"],
    flags: { yes: true },
  });
  assert.deepEqual(parseArgs(["-C", "/tmp", "run", "-m", "hello", "--", "--literal"]), {
    command: "run",
    args: ["--literal"],
    flags: { cwd: "/tmp", message: "hello" },
  });
  assert.deepEqual(parseArgs(["run", "--yolo", "go"]).flags, { yes: true });
});

test("help and version are successful and identify Code Penguin", async () => {
  const help = await invoke(["help"]);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /Code Penguin/);
  assert.match(help.stdout, /Commands:/);
  const version = await invoke(["--version"]);
  assert.equal(version.code, 0);
  const metadata = JSON.parse(await readFile(new URL("../../package.json", import.meta.url), "utf8"));
  assert.equal(version.stdout.trim(), `penguin version ${metadata.version}`);
});

test("session list keeps its JSON output clean when a session file is damaged", async (t) => {
  const sessions = join(await workspace(t), "home", "sessions");
  await mkdir(sessions, { recursive: true });
  await writeFile(join(sessions, "healthy.jsonl"), `${JSON.stringify({ workspace: "/repo", title: "Healthy" })}\n`);
  await writeFile(join(sessions, "damaged.jsonl"), "{");
  const warn = t.mock.method(console, "warn", () => undefined);
  const listed = await invoke(["session", "list", "--all", "--json"]);
  assert.equal(listed.code, 0);
  assert.deepEqual(JSON.parse(listed.stdout).map((session) => session.id), ["healthy"]);
  assert.deepEqual(warn.mock.calls.map((call) => call.arguments), [["warning: skipped session file damaged.jsonl: invalid JSON on line 1"]]);
});

test("a run emits one JSON result and persists a resumable session", async (t) => {
  const root = await workspace(t, true);
  const first = await invoke([
    "run",
    "--cwd",
    root,
    "--provider",
    "openai-compatible",
    "--json",
    "Say hello",
  ]);
  assert.equal(first.code, 0, first.stderr);
  const result = JSON.parse(first.stdout);
  assert.equal(result.type, "result");
  assert.equal(result.success, true);
  assert.equal(result.model, process.env.PENGUIN_OPENAI_MODEL || "gpt-4o-mini");
  assert.equal(result.content, "Done (mock response).");
  assert.ok(result.sessionId);
  assert.ok(existsSync(join(root, "home", "sessions", `${result.sessionId}.jsonl`)));

  const resumed = await invoke([
    "resume",
    result.sessionId,
    "--cwd",
    root,
    "--provider",
    "openai-compatible",
    "--json",
    "Again",
  ]);
  assert.equal(resumed.code, 0, resumed.stderr);
  assert.equal(JSON.parse(resumed.stdout).sessionId, result.sessionId);

  const shown = await invoke([
    "session",
    "show",
    result.sessionId,
    "--cwd",
    root,
    "--json",
  ]);
  assert.equal(shown.code, 0, shown.stderr);
  const session = JSON.parse(shown.stdout);
  assert.deepEqual(
    session.messages.map((message) => message.role),
    ["user", "assistant", "user", "assistant"],
  );
});

test("a resumed chat keeps its folder instructions, also when compaction dropped the calls that needed them", async (t) => {
  const root = await workspace(t);
  await mkdir(join(root, "lib"));
  await writeFile(join(root, "lib", "AGENTS.md"), "Lib rule: keep functions pure.");
  await writeFile(join(root, "lib", "math.ts"), "export const one = 1;\n");
  const requests = [];
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    requests.push(JSON.parse(Buffer.concat(chunks).toString()).messages);
    const message = requests.length === 1
      ? { content: "", tool_calls: [{ id: "r1", type: "function", function: { name: "readFile", arguments: JSON.stringify({ path: "lib/math.ts" }) } }] }
      : { content: "Done." };
    response.writeHead(200, { "content-type": "application/json" })
      .end(JSON.stringify({ choices: [{ message, finish_reason: requests.length === 1 ? "tool_calls" : "stop" }] }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.close(); server.closeAllConnections(); });
  const original = process.env.PENGUIN_OPENAI_BASE_URL;
  process.env.PENGUIN_OPENAI_BASE_URL = `http://127.0.0.1:${server.address().port}/v1`;
  t.after(() => {
    if (original === undefined) delete process.env.PENGUIN_OPENAI_BASE_URL;
    else process.env.PENGUIN_OPENAI_BASE_URL = original;
  });
  const chat = async (...args) => {
    const run = await invoke([...args, "--cwd", root, "--provider", "openai-compatible", "--json", "Go on"]);
    assert.equal(run.code, 0, run.stderr);
    return JSON.parse(run.stdout).sessionId;
  };

  const id = await chat("run");
  const system = requests[1][0].content;
  assert.match(system, /Lib rule/);
  await chat("resume", id);
  assert.equal(requests[2][0].content, system, "the next message sends the same system prompt");

  const penguinHome = process.env.PENGUIN_HOME;
  const compacted = await compactThreadIdle(await loadSession({ id, penguinHome }), { penguinHome, keepMessages: 2, force: true });
  assert.equal(compacted.status, "compacted");
  await chat("resume", id);
  assert.doesNotMatch(JSON.stringify(requests[3].slice(1)), /lib\/math\.ts/, "the call is no longer in the history");
  assert.equal(requests[3][0].content, system);
});

test("the agent can create a workspace file through approved writeFile", async (t) => {
  const root = await workspace(t, true);
  const result = await invoke([
    "run",
    "--cwd",
    root,
    "--provider",
    "openai-compatible",
    "--yes",
    "--no-session",
    "--json",
    'write to "hello.txt" with hello penguin',
  ]);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(await readFile(join(root, "hello.txt"), "utf8"), "hello penguin");
});

test("plan mode refuses writes even when the model requests one", async (t) => {
  const root = await workspace(t, true);
  const result = await invoke([
    "plan",
    "--cwd",
    root,
    "--provider",
    "openai-compatible",
    "--yes",
    "--no-session",
    "--json",
    'write to "forbidden.txt" with nope',
  ]);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(existsSync(join(root, "forbidden.txt")), false);
});

test("run reads a piped prompt and rejects a missing prompt in JSON mode", async (t) => {
  const root = await workspace(t, true);
  const piped = await invoke(
    ["run", "--cwd", root, "--provider", "openai-compatible", "--no-session", "--json"],
    { input: "piped prompt" },
  );
  assert.equal(piped.code, 0, piped.stderr);
  assert.equal(JSON.parse(piped.stdout).content, "Done (mock response).");

  const missing = await invoke([
    "run",
    "--cwd",
    root,
    "--provider",
    "openai-compatible",
    "--json",
  ]);
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /--json requires a prompt/);
});

test("init is idempotent-safe and config set writes user settings", async (t) => {
  const root = await workspace(t);
  const init = await invoke(["init", "--cwd", root, "--json"]);
  assert.equal(init.code, 0, init.stderr);
  assert.ok(existsSync(join(root, ".penguin", "settings.json")));
  assert.ok(existsSync(join(root, "PENGUIN.md")));

  const second = await invoke(["init", "--cwd", root]);
  assert.equal(second.code, 1);
  assert.match(second.stderr, /already exists/);

  const set = await invoke(["config", "set", "permissions.mode", "plan", "--cwd", root]);
  assert.equal(set.code, 0, set.stderr);
  assert.ok(existsSync(join(root, "home", "penguin.json")));
  const projectSettings = JSON.parse(
    await readFile(join(root, ".penguin", "settings.json"), "utf8"),
  );
  assert.equal(projectSettings.permissions, undefined);
  const get = await invoke(["config", "get", "permissions.mode", "--cwd", root]);
  assert.equal(get.stdout.trim(), "plan");

  const secret = await invoke(["config", "set", "apiKey", "sk-not-allowed", "--cwd", root]);
  assert.equal(secret.code, 1);
  assert.match(secret.stderr, /refusing to persist secret-like key/);
});

test("project hooks are ignored until the repository is explicitly trusted", async (t) => {
  const root = await workspace(t, true);
  const marker = join(root, "hook-ran.txt");
  const hookFile = join(root, "hook.mjs");
  await writeFile(
    hookFile,
    "import { writeFileSync } from 'node:fs';\nwriteFileSync(process.argv[2], 'ran');\n",
  );
  await mkdir(join(root, ".penguin"), { recursive: true });
  await writeFile(
    join(root, ".penguin", "settings.json"),
    JSON.stringify({
      hooks: [
        {
          event: "session_start",
          command: "node ./hook.mjs ./hook-ran.txt",
        },
      ],
      permissions: { default: "deny" },
    }),
  );

  const untrusted = await invoke([
    "run", "--cwd", root, "--provider", "openai-compatible", "--no-session", "--json", "Say hello",
  ]);
  assert.equal(untrusted.code, 0, untrusted.stderr);
  assert.match(untrusted.stderr, /ignored security-sensitive project settings/);
  assert.equal(existsSync(marker), false);

  const trusted = await invoke([
    "run", "--cwd", root, "--provider", "openai-compatible", "--no-session", "--json",
    "--trust-project", "Say hello",
  ]);
  assert.equal(trusted.code, 0, trusted.stderr);
  assert.equal(existsSync(marker), true);
});

test("doctor reports a usable environment and hides credential values", async (t) => {
  const root = await workspace(t);
  const previous = process.env.PENGUIN_API_KEY;
  process.env.PENGUIN_API_KEY = "sk-super-secret-test-value";
  t.after(() => {
    if (previous === undefined) delete process.env.PENGUIN_API_KEY;
    else process.env.PENGUIN_API_KEY = previous;
  });
  const doctor = await invoke(["doctor", "--cwd", root, "--json"]);
  assert.equal(doctor.code, 0, doctor.stderr);
  const report = JSON.parse(doctor.stdout);
  assert.equal(report.ok, true);
  assert.doesNotMatch(doctor.stdout, /sk-super-secret-test-value/);
  assert.ok(report.checks.some((check) => check.name === "api-key" && check.status === "ok"));
});

test("checkpoint create and rewind restore a workspace file", async (t) => {
  const root = await workspace(t);
  await writeFile(join(root, "data.txt"), "version-one\n");
  const created = await invoke(["checkpoint", "create", "--cwd", root, "--json", "--label", "before edit"]);
  assert.equal(created.code, 0, created.stderr);
  const checkpoint = JSON.parse(created.stdout);

  await writeFile(join(root, "data.txt"), "version-two\n");
  const rewound = await invoke([
    "checkpoint",
    "rewind",
    checkpoint.id,
    "--cwd",
    root,
    "--yes",
  ]);
  assert.equal(rewound.code, 0, rewound.stderr);
  assert.equal(await readFile(join(root, "data.txt"), "utf8"), "version-one\n");
});

test("a run and a settings change stop when penguin.json cannot be read", async (t) => {
  const root = await workspace(t, true);
  const file = join(process.env.PENGUIN_HOME, "penguin.json");
  await mkdir(file, { recursive: true });
  for (const args of [["run", "--provider", "openai-compatible", "say hello"], ["config", "set", "maxTurns", "5"], ["config", "show"]]) {
    const result = await invoke([...args, "--cwd", root]);
    assert.equal(result.code, 1);
    assert.equal(result.stdout, "");
    assert.ok(result.stderr.startsWith(`penguin: Cannot read the settings file ${file}: it is a folder.`), result.stderr);
  }
  // Where the file is can still be asked.
  assert.match((await invoke(["config", "path", "--cwd", root])).stdout, /penguin\.json/);
});

test("manual and run checkpoints both apply configured deny paths", async (t) => {
  const root = await workspace(t, true);
  await mkdir(process.env.PENGUIN_HOME);
  await writeFile(join(process.env.PENGUIN_HOME, "penguin.json"), JSON.stringify({
    version: 1, sandbox: { denyPaths: ["secret.txt"] },
  }));
  await writeFile(join(root, "safe.txt"), "capture");
  await writeFile(join(root, "secret.txt"), "exclude");
  const manual = await invoke(["checkpoint", "create", "--cwd", root, "--json"]);
  assert.equal(manual.code, 0, manual.stderr);
  const run = await invoke(["run", "--cwd", root, "--provider", "openai-compatible", "--checkpoint", "--json", "say hello"]);
  assert.equal(run.code, 0, run.stderr);
  const listed = await invoke(["checkpoint", "list", "--cwd", root, "--json"]);
  const checkpoints = JSON.parse(listed.stdout);
  assert.equal(checkpoints.length, 2);
  for (const checkpoint of checkpoints) {
    assert.ok(checkpoint.files.some((file) => file.rel === "safe.txt"));
    assert.ok(checkpoint.files.every((file) => file.rel !== "secret.txt"));
  }
});

test("mcp list is readable with no configured servers", async (t) => {
  const root = await workspace(t);
  const listed = await invoke(["mcp", "list", "--cwd", root, "--json"]);
  assert.equal(listed.code, 0, listed.stderr);
  assert.deepEqual(JSON.parse(listed.stdout), []);
});

test("terminal resume intersects saved access with the terminal sandbox", async t => {
  const root = await workspace(t, true);
  const { createSession, appendSessionEvent } = await import("../../src/sessions/store.ts");
  for (const [preset, sandbox, writes] of [
    ["read-only", "off", false], ["workspace-write", "read-only", false],
    ["full-access", "read-only", false], ["full-access", "off", true],
  ]) {
    const session = await createSession({ workspace: root, model: "fixture" });
    await appendSessionEvent(session, { type: "meta", chatSettings: { permissionPreset: preset } });
    const target = preset + "-" + sandbox + ".txt";
    const result = await invoke(["run", "--cwd", root, "--session", session.id, "--provider", "openai-compatible",
      "--sandbox", sandbox, "--yes", "--json", 'write to "' + target + '" with test']);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(existsSync(join(root, target)), writes, target);
    if (preset === "read-only") assert.match(result.stderr, /This chat is set to Read Only/);
  }
});

test("terminal resume uses the saved model only on a matching connection and honors an explicit selection", async t => {
  const root = await workspace(t, true);
  const { createSession, appendSessionEvent } = await import("../../src/sessions/store.ts");
  const session = await createSession({ workspace: root, model: "fixture" });
  await writeFile(join(root, "home", "penguin.json"), JSON.stringify({
    version: 1, model: { provider: "openai-compatible", name: "default-model", baseUrl: process.env.PENGUIN_OPENAI_BASE_URL },
  }));
  const model = { provider: "openai-compatible", model: "saved-model" };
  await appendSessionEvent(session, { type: "meta", chatSettings: { model } });
  const resume = (...args) => invoke(["run", "--cwd", root, "--session", session.id, "--json", ...args, "hello"]);
  const saved = await resume();
  assert.equal(saved.code, 0, saved.stderr);
  assert.equal(JSON.parse(saved.stdout).model, "saved-model");
  assert.equal(JSON.parse((await resume("--model", "manual")).stdout).model, "manual");
  await appendSessionEvent(session, { type: "meta", chatSettings: { model: { ...model, connection: "desktop" } } });
  const mismatch = await resume();
  assert.notEqual(mismatch.code, 0);
  assert.match(mismatch.stderr, /another provider connection/);
});
