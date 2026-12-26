// Eager Antigravity model discovery (antigravityRuntime.models): a short
// sandboxed ACP probe, cached per workspace, merged with an open chat's
// session configuration.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { antigravityModels, antigravityRuntime, resetAntigravityModelCache } from "../../src/runtime/antigravity.ts";
import { codexRuntime } from "../../src/runtime/codex.ts";
import { nodeLauncher } from "../fixtures/childProcess.mjs";

const peer = `import process from "node:process";
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const log = process.argv.find((arg) => arg.startsWith("--log=")).slice(6);
const record = (entry) => appendFileSync(log, JSON.stringify(entry) + "\\n");
record({ launch: process.argv.slice(3), cwd: process.cwd() });
const emit = (message) => console.log(JSON.stringify({ jsonrpc: "2.0", ...message }));
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  record({ method, params });
  if (method === "initialize") {
    if (process.cwd().endsWith("unsigned")) emit({ id, error: { code: -32000, message: "Authentication required" } });
    else emit({ id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { close: {} } } } });
  } else if (method === "session/new") {
    if (process.cwd().endsWith("broken")) process.exit(3);
    emit({ id, result: { sessionId: "probe-1", configOptions: [
      { id: "model", category: "model", type: "select", currentValue: "fixture-agy", options: [
        { value: "fixture-agy", name: "Fixture Antigravity" }, { value: "fixture-agy-alt", name: "Fixture Alternate" }] },
      { id: "thought_level", category: "thought_level", type: "select", currentValue: "high",
        options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }] },
    ] } });
  } else if (method === "session/close") emit({ id, result: {} });
  else if (id !== undefined) emit({ id, error: { code: -32601, message: "unsupported" } });
}
`;

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), "penguin-agy-models-"));
  const bin = join(root, "bin");
  const log = join(root, "agy.log");
  await mkdir(bin);
  for (const name of ["workspace", "unsigned", "broken", "other"]) await mkdir(join(root, name));
  await writeFile(join(root, "peer.mjs"), peer);
  await writeFile(log, "");
  await writeFile(join(bin, "agy"), nodeLauncher(join(root, "peer.mjs"), `--log=${log}`), { mode: 0o700 });
  const oldPath = process.env.PATH;
  process.env.PATH = `${bin}:${oldPath}`;
  resetAntigravityModelCache();
  t.after(async () => {
    process.env.PATH = oldPath;
    resetAntigravityModelCache();
    await rm(root, { force: true, recursive: true });
  });
  const entries = async () => (await readFile(log, "utf8")).split("\n").filter(Boolean).map((line) => JSON.parse(line));
  const launches = async () => (await entries()).filter((entry) => entry.launch);
  return { root, entries, launches };
}

test("Antigravity advertises a model catalog like Codex", () => {
  assert.equal(antigravityRuntime.modelSource, "catalog");
  assert.equal(codexRuntime.modelSource, "catalog");
});

test("models() probes a sandboxed ACP session, closes it, and returns RuntimeModel[]", async (t) => {
  const { root, entries } = await setup(t);
  const cwd = join(root, "workspace");
  const models = await antigravityRuntime.models(cwd);
  assert.deepEqual(models, [
    { id: "fixture-agy", name: "Fixture Antigravity", defaultModel: true, efforts: ["low", "high"], defaultEffort: "high" },
    { id: "fixture-agy-alt", name: "Fixture Alternate", defaultModel: false, efforts: [], defaultEffort: undefined },
  ]);
  const log = await entries();
  assert.deepEqual(log[0].launch, ["acp", "--sandbox"]);
  assert.equal(log[0].cwd, cwd);
  const opened = log.find(({ method }) => method === "session/new");
  assert.deepEqual(opened.params, { cwd, mcpServers: [] });
  assert.deepEqual(log.find(({ method }) => method === "session/close").params, { sessionId: "probe-1" });
  assert.ok(!log.some(({ method }) => method === "session/prompt"));
});

test("catalogs are cached per workspace and concurrent requests share one probe", async (t) => {
  const { root, launches } = await setup(t);
  const cwd = join(root, "workspace");
  const [first, second, third] = await Promise.all([1, 2, 3].map(() => antigravityRuntime.models(cwd)));
  assert.deepEqual(first, second);
  assert.deepEqual(second, third);
  assert.equal((await launches()).length, 1);
  await antigravityRuntime.models(cwd);
  assert.equal((await launches()).length, 1, "served from the cache");
  await antigravityRuntime.models(join(root, "other"));
  assert.equal((await launches()).length, 2, "another workspace probes again");
});

test("failures are mapped and never cached", async (t) => {
  const { root, launches } = await setup(t);
  const unsigned = join(root, "unsigned");
  await assert.rejects(antigravityRuntime.models(unsigned), { message: "Sign in with the official Antigravity CLI using agy acp --login." });
  await assert.rejects(antigravityRuntime.models(unsigned), /agy acp --login/);
  assert.equal((await launches()).length, 2);
  await assert.rejects(antigravityRuntime.models(join(root, "broken")), /disconnected/);
});

test("an open chat's session configuration selects the default and survives a failed probe", async (t) => {
  const { root } = await setup(t);
  const configuration = { model: "fixture-agy-alt", effort: "medium",
    models: [{ id: "fixture-agy-alt", name: "Fixture Alternate" }, { id: "session-only", name: "Session Only" }],
    efforts: [{ id: "medium", name: "Medium" }] };
  const merged = await antigravityRuntime.models(join(root, "workspace"), { configuration, providers: async () => [] });
  assert.deepEqual(merged.map(({ id, defaultModel, efforts, defaultEffort }) => [id, defaultModel, efforts, defaultEffort]), [
    ["fixture-agy", false, [], undefined],
    ["fixture-agy-alt", true, ["medium"], "medium"],
    ["session-only", false, [], undefined],
  ]);
  const fallback = await antigravityRuntime.models(join(root, "unsigned"), { configuration, providers: async () => [] });
  assert.deepEqual(fallback.map(({ id, defaultModel }) => [id, defaultModel]), [["fixture-agy-alt", true], ["session-only", false]]);
  assert.deepEqual(antigravityModels(undefined, undefined), []);
});

test("an untrusted catalog request never launches agy", async (t) => {
  const { root, launches } = await setup(t);
  assert.deepEqual(await antigravityRuntime.models(join(root, "workspace"), { trusted: false }), []);
  assert.deepEqual(await launches(), []);
});
