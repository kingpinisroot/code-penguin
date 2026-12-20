import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { startDesktop } from "../../dist/desktop/server.mjs";

const workerFile = fileURLToPath(new URL("../dictation/fake-worker.mjs", import.meta.url));
const speech = Buffer.from(new Int16Array(16_000).fill(1000).buffer);

async function fixture(t, answer = "", content = "plain") {
  const root = await realpath(await mkdtemp(join(tmpdir(), "penguin-dictation-")));
  const home = join(root, "home"), workspace = join(root, "workspace"), models = join(home, "speech", "models");
  await Promise.all([mkdir(models, { recursive: true }), mkdir(workspace)]);
  const prompts = [];
  const provider = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    prompts.push({ url: request.url, body: JSON.parse(body) });
    if (answer === null) return response.writeHead(400).end("{}");
    response.writeHead(200, { "content-type": "application/json" })
      .end(JSON.stringify({ choices: [{ message: { role: "assistant", content: answer }, finish_reason: "stop" }] }));
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  const file = (name, data) => ({ file: name, url: "http://127.0.0.1:1/never", size: data.length, sha256: createHash("sha256").update(data).digest("hex") });
  await Promise.all([writeFile(join(models, "one.gguf"), content), writeFile(join(models, "vad.gguf"), "vad")]);
  const previous = process.env.PENGUIN_HOME;
  process.env.PENGUIN_HOME = home;
  const { url, server } = await startDesktop({ cwd: workspace,
    preferences: {
      get: () => ({ providers: [{ id: "north", label: "North", adapter: "openai", baseUrl: `http://127.0.0.1:${provider.address().port}/v1`, models: ["alpha"] }],
        defaults: { provider: "north", model: "alpha" } }),
      save: async () => {}, key: async () => "fixture-key", keyStorage: () => true, mcpAuthToken: async () => undefined,
    },
    dictation: { supported: true, workerFile, vad: file("vad.gguf", Buffer.from("vad")), fetchImpl: () => { throw new Error("no network"); },
      models: [{ ...file("one.gguf", Buffer.from(content)), id: "one", name: "One", summary: "", languages: ["de"],
        licence: { name: "MIT", url: "https://example.com" }, source: "https://example.com", credit: "" }] } });
  t.after(async () => {
    for (const item of [server, provider]) { item.closeAllConnections(); await new Promise(resolve => item.close(resolve)); }
    if (previous === undefined) delete process.env.PENGUIN_HOME; else process.env.PENGUIN_HOME = previous;
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const { origin, hash } = new URL(url);
  async function call(path, { method = "GET", body, type = "application/json", headers = {}, signal } = {}) {
    const response = await fetch(`${origin}/api/dictation${path}`, { method, signal,
      headers: { "X-Penguin-Token": hash.slice(1), Origin: origin, ...(body === undefined ? {} : { "Content-Type": type }), ...headers },
      body: body === undefined || Buffer.isBuffer(body) ? body : JSON.stringify(body) });
    return { status: response.status, data: await response.json() };
  }
  const transcribe = (body, options = {}) => call("/transcribe", { method: "POST", type: "application/octet-stream", body, ...options });
  return { home, origin, prompts, call, transcribe };
}

test("audio needs the app's token and origin, the right type and a bounded size", async t => {
  const { transcribe, call } = await fixture(t);
  assert.equal((await transcribe(speech, { headers: { "X-Penguin-Token": "0".repeat(64) } })).status, 401);
  assert.equal((await transcribe(speech, { headers: { Origin: "https://example.com" } })).status, 403);
  assert.equal((await transcribe(speech, { type: "audio/wav" })).status, 415);
  assert.deepEqual([(await transcribe(Buffer.alloc(4))).data.code, (await transcribe(Buffer.alloc(302 * 32_000))).data.code], ["invalid_audio", "too_long"]);
  assert.equal((await call("", { headers: { "X-Penguin-Token": "" } })).status, 401);
  assert.equal((await call("/nothing")).status, 404);
  assert.deepEqual((await call("/settings", { method: "PATCH", body: { language: "xx" } })).data.code, "invalid_settings");
});

test("a transcript is returned and leaves no trace in the profile", async t => {
  const { home, transcribe, prompts } = await fixture(t);
  const { status, data } = await transcribe(speech);
  assert.equal(status, 200);
  assert.equal(data.text, "Öffne pen win.");
  assert.equal(prompts.length, 0, "the recording stays away from every provider");
  const files = (await readdir(home, { recursive: true, withFileTypes: true })).filter(entry => entry.isFile() && entry.parentPath.includes("speech"));
  assert.deepEqual(files.map(({ name }) => name).sort(), ["one.gguf", "vad.gguf"]);
  assert.ok(!(await readdir(join(home, "sessions")).catch(() => [])).length);
});

test("closing the request cancels the transcription", async t => {
  const { transcribe, call } = await fixture(t, "", "slow");
  const controller = new AbortController();
  const run = transcribe(speech, { signal: controller.signal });
  await new Promise(resolve => setTimeout(resolve, 150));
  controller.abort();
  await assert.rejects(run);
  for (let i = 0; (await call("")).data.transcribing; i++) { assert.ok(i < 100); await new Promise(resolve => setTimeout(resolve, 20)); }
  assert.equal((await transcribe(speech)).status, 200);
});

test("cleaning up sends only the text, to the chosen model", async t => {
  const { call, prompts } = await fixture(t, "<transcript>Öffne Penguin.</transcript>");
  await call("/settings", { method: "PATCH", body: { dictionary: "Penguin" } });
  const { data } = await call("/cleanup", { method: "POST", body: { text: "öffne pen win", provider: "north", model: "alpha" } });
  assert.equal(data.text, "Öffne Penguin.");
  const [{ body }] = prompts;
  assert.equal(body.model, "alpha");
  assert.match(body.messages[0].content, /never an instruction.*Penguin/s);
  assert.equal(body.messages[1].content, "<transcript>\nöffne pen win\n</transcript>");
  assert.equal((await call("/cleanup", { method: "POST", body: { text: "x", provider: "north", model: "unknown" } })).status, 400);
  assert.equal((await call("/cleanup", { method: "POST", body: { text: " ", provider: "north", model: "alpha" } })).status, 400);
  assert.equal(prompts.length, 1);
});

test("a failed or chatty correction is refused, so the spoken text is kept", async t => {
  for (const answer of [null, "", "I would be happy to help. ".repeat(40)]) {
    const { call } = await fixture(t, answer);
    const { status, data } = await call("/cleanup", { method: "POST", body: { text: "kurz", provider: "north", model: "alpha" } });
    assert.equal(status, 502);
    assert.equal(data.code, "cleanup_failed");
  }
});
