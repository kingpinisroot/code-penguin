import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { mkdtemp, readdir, readFile, rm, stat, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { DictationService } from "../../src/dictation/service.ts";

const workerFile = fileURLToPath(new URL("./fake-worker.mjs", import.meta.url));
const digest = (data) => createHash("sha256").update(data).digest("hex");
const speech = Buffer.from(new Int16Array(16_000).fill(1000).buffer);

async function setup(t, { content = "plain model", serve, sha256 } = {}) {
  const home = await mkdtemp(path.join(tmpdir(), "penguin-speech-"));
  const data = Buffer.from(content);
  const vadData = Buffer.from("vad");
  const requests = [];
  const server = createServer((request, response) => {
    requests.push({ url: request.url, range: request.headers.range, headers: request.headers });
    const body = request.url === "/vad" ? vadData : data;
    if (request.url !== "/vad" && serve) return serve(request, response, body, requests);
    const from = Number(request.headers.range?.match(/^bytes=(\d+)-$/)?.[1] ?? 0);
    response.writeHead(from ? 206 : 200, from ? { "Content-Range": `bytes ${from}-${body.length - 1}/${body.length}` } : {});
    response.end(body.subarray(from));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const model = (id) => ({
    id, name: id, summary: "", languages: ["en", "de"], licence: { name: "MIT", url: "https://example.com" }, source: "https://example.com",
    credit: "Test", file: `${id}.gguf`, url: `${base}/${id}`, size: data.length, sha256: sha256 ?? digest(data),
  });
  const options = { penguinHome: home, workerFile, supported: true, models: [model("one"), model("two")],
    vad: { file: "vad.gguf", url: `${base}/vad`, size: vadData.length, sha256: digest(vadData) } };
  const services = [];
  const open = (extra = {}) => { const service = new DictationService({ ...options, ...extra }); services.push(service); return service; };
  t.after(async () => {
    await Promise.all(services.map((service) => service.shutdown()));
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await rm(home, { recursive: true, force: true });
  });
  return { home, directory: path.join(home, "speech", "models"), service: open(), open, requests, data };
}

async function settled(service) {
  for (let i = 0; i < 400; i++) {
    const status = await service.status();
    if (status.state !== "downloading") return status;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail("The download did not finish.");
}

test("the first download stores verified private files, then everything works offline", async (t) => {
  const { service, open, directory, requests, home } = await setup(t);
  assert.equal((await service.status()).state, "missing");
  await assert.rejects(service.transcribe(speech), { code: "model_missing" });
  await service.download("one");
  const status = await settled(service);
  assert.equal(status.downloadError, null);
  assert.equal(status.state, "ready");
  assert.deepEqual((await readdir(directory)).sort(), ["one.gguf", "vad.gguf"]);
  assert.equal((await stat(directory)).mode & 0o777, 0o700);
  assert.equal((await stat(path.join(directory, "one.gguf"))).mode & 0o777, 0o600);
  // Nothing about the user or the app reaches the model server.
  assert.ok(requests.every(({ headers }) => !headers.cookie && !headers.authorization && !headers.referer));
  const count = requests.length;

  const offline = open({ fetchImpl: () => assert.fail("no network after the download") });
  const result = await offline.transcribe(speech);
  assert.equal(result.text, "Öffne pen win.");
  assert.equal(result.audioMs, 1000);
  assert.equal(result.device, "gpu");
  assert.equal((await offline.transcribe(Buffer.alloc(32_000))).text, "");
  assert.equal(requests.length, count);

  // No recording and no transcript is left behind.
  const files = (await readdir(home, { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile());
  assert.deepEqual(files.map(({ name }) => name).sort(), ["one.gguf", "settings.json", "vad.gguf"]);
  assert.doesNotMatch(await readFile(path.join(home, "speech", "settings.json"), "utf8"), /pen win/i);
});

test("a cancelled or interrupted download continues where it stopped", async (t) => {
  let open;
  const { service, directory, requests } = await setup(t, {
    content: "0123456789".repeat(100),
    serve(request, response, body, all) {
      const from = Number(request.headers.range?.match(/\d+/)?.[0] ?? 0);
      if (all.filter(({ url }) => url === "/one").length === 1) {
        response.writeHead(200);
        response.write(body.subarray(0, 400));
        open = response;
        return;
      }
      if (all.filter(({ url }) => url === "/one").length === 2) {
        response.writeHead(206, { "Content-Range": `bytes ${from}-999/1000` });
        response.write(body.subarray(from, 700));
        setTimeout(() => response.destroy(), 50);
        return;
      }
      response.writeHead(206, { "Content-Range": `bytes ${from}-999/1000` });
      response.end(body.subarray(from));
    },
  });
  await service.download("one");
  while ((await service.status()).download?.received !== 403) await new Promise((resolve) => setTimeout(resolve, 5));
  await assert.rejects(service.download("two"), { code: "busy" });
  await service.cancelDownload();
  open.destroy();
  let status = await service.status();
  assert.equal(status.state, "missing");
  assert.equal(status.downloadError, null);
  assert.equal(status.models[0].partial, 400);

  await service.download("one");
  status = await settled(service);
  assert.equal(status.downloadError.code, "download_failed");
  assert.equal(status.models[0].partial, 700);

  await service.download("one");
  status = await settled(service);
  assert.equal(status.state, "ready");
  assert.deepEqual(requests.filter(({ url }) => url === "/one").map(({ range }) => range), [undefined, "bytes=400-", "bytes=700-"]);
  assert.equal((await readFile(path.join(directory, "one.gguf"), "utf8")).length, 1000);
});

test("a server that ignores the range restarts the file", async (t) => {
  const { service, directory } = await setup(t, { content: "abcdef", serve: (_request, response, body) => response.end(body) });
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, "one.gguf.part"), "abc");
  await service.download("one");
  assert.equal((await settled(service)).state, "ready");
  assert.equal(await readFile(path.join(directory, "one.gguf"), "utf8"), "abcdef");
});

test("a changed, oversized or refused model is never installed", async (t) => {
  for (const [serve, code, options] of [
    [undefined, "checksum_mismatch", { sha256: "0".repeat(64) }],
    [(_request, response, body) => response.end(Buffer.concat([body, body])), "checksum_mismatch", {}],
    [(_request, response) => { response.writeHead(503); response.end("secret detail"); }, "download_failed", {}],
  ]) {
    const { service, directory } = await setup(t, { serve, ...options });
    await service.download("one");
    const status = await settled(service);
    assert.equal(status.downloadError.code, code);
    assert.doesNotMatch(status.downloadError.message, /secret/);
    assert.equal(status.state, "missing");
    assert.deepEqual(await readdir(directory), ["vad.gguf"]);
  }
});

async function ready(t, content) {
  const context = await setup(t, { content });
  await context.service.download("one");
  assert.equal((await settled(context.service)).state, "ready");
  return context;
}

test("settings reach the model, survive a restart and reject bad values", async (t) => {
  const { service, open } = await ready(t, "echo");
  await service.update({ language: "de", dictionary: "Penguin\npen win => Penguin", device: "cpu", trimSilence: false, removeFillers: false });
  await service.update({ projectDictionary: { id: "project-1", text: "Geist" } });
  const heard = JSON.parse((await service.transcribe(speech, { projectId: "project-1" })).text);
  assert.deepEqual(heard, { samples: 16_000, language: "de", vocabulary: ["Geist", "Penguin"], trimSilence: false, device: "cpu" });
  assert.deepEqual(JSON.parse((await service.transcribe(speech, { projectId: "other" })).text).vocabulary, ["Penguin"]);
  assert.equal((await open().settings()).projectDictionaries["project-1"], "Geist");
  for (const bad of [{ language: "xx" }, { model: "three" }, { unloadAfter: 0 }, { removeFillers: "yes" }, { nope: 1 },
    { projectDictionaries: {} }, { projectDictionary: { id: "../x", text: "" } }, { device: "tpu" }]) {
    await assert.rejects(service.update(bad), { code: "invalid_settings" }, JSON.stringify(bad));
  }
  assert.equal((await service.settings()).language, "de");
});

test("recordings are bounded and run one at a time", async (t) => {
  const { service } = await ready(t, "slow");
  await assert.rejects(service.transcribe(Buffer.alloc(10)), { code: "invalid_audio" });
  await assert.rejects(service.transcribe(Buffer.alloc(302 * 32_000)), { code: "too_long" });
  const first = service.transcribe(speech);
  await assert.rejects(service.transcribe(speech), { code: "busy" });
  assert.throws(() => service.unload(), { code: "busy" });
  await assert.rejects(service.remove("one"), { code: "busy" });
  assert.equal((await first).text, "Öffne pen win.");
  const status = await service.status();
  assert.deepEqual(status.engine, { state: "loaded", device: "gpu" });
  assert.equal(status.transcribing, null);
});

test("cancelling stops the run, even a stuck one, and the next run works", async (t) => {
  const { service } = await ready(t, "slow");
  const controller = new AbortController();
  const run = service.transcribe(speech, { signal: controller.signal });
  setTimeout(() => controller.abort(), 100);
  await assert.rejects(run, { code: "cancelled" });
  assert.equal((await service.transcribe(speech)).text, "Öffne pen win.");

  const stuck = (await ready(t, "stuck")).service;
  // Load first: an abort during loading keeps the engine for the next run.
  await stuck.prepare();
  const abort = new AbortController();
  const pending = stuck.transcribe(speech, { signal: abort.signal });
  setTimeout(() => abort.abort(), 100);
  await assert.rejects(pending, { code: "cancelled" });
  assert.equal((await stuck.status()).engine.state, "unloaded");
});

test("a failing graphics card falls back to the processor", async (t) => {
  for (const mode of ["gpu-broken", "crash-gpu"]) {
    const { service } = await ready(t, mode);
    const result = await service.transcribe(speech);
    assert.equal(result.text, "Öffne pen win.");
    assert.equal(result.device, "cpu");
  }
});

test("the model can be loaded early, unloaded and deleted", async (t) => {
  const { service, directory } = await ready(t, "plain");
  await service.prepare();
  assert.equal((await service.status()).engine.state, "loaded");
  service.unload();
  assert.deepEqual((await service.status()).engine, { state: "unloaded", device: null });
  await service.prepare();
  await service.remove("one");
  const status = await service.status();
  assert.equal(status.state, "missing");
  assert.equal(status.engine.state, "unloaded");
  assert.deepEqual(await readdir(directory), ["vad.gguf"]);
});

test("the speech process gets no API keys", async (t) => {
  process.env.PENGUIN_TEST_API_KEY = "sk-secret-value";
  t.after(() => { delete process.env.PENGUIN_TEST_API_KEY; });
  const { service } = await ready(t, "env");
  const env = JSON.parse((await service.transcribe(speech)).text);
  assert.equal(env.ELECTRON_RUN_AS_NODE, "1");
  assert.equal(env.PENGUIN_TEST_API_KEY, undefined);
});

test("an unsupported system says so instead of downloading", async (t) => {
  const { open, requests } = await setup(t);
  const service = open({ supported: false });
  assert.equal((await service.status()).supported, false);
  await assert.rejects(service.download("one"), { code: "unsupported" });
  await assert.rejects(service.transcribe(speech), { code: "unsupported" });
  assert.equal(requests.length, 0);
});
