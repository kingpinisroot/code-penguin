import assert from "node:assert/strict";
import { once } from "node:events";
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, truncate, utimes, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { startDesktop } from "../../dist/desktop/server.mjs";
import {
  PASTED_IMAGE_LIMITS, PastedImageError, checkPastedImagePath, decodeImageDataUrl,
  discardPastedImage, markPastedImagesUsed, pastedImageDirectory, pastedImageType,
  pngDimensions, prunePastedImages, savePastedImage, takePastedImageRequest,
} from "../../src/desktop/pasted-images.ts";

const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82]);
const JPEG = Buffer.from([255, 216, 255, 224, 0, 16, 74, 70, 73, 70, 0, 1, 1, 0]);
const GIF89 = Buffer.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 1, 0, 1, 0, 0x80, 0]);
const GIF87 = Buffer.from([0x47, 0x49, 0x46, 0x38, 0x37, 0x61, 1, 0, 1, 0, 0x80, 0]);
const WEBP = Buffer.concat([Buffer.from("RIFF"), Buffer.from([0x18, 0, 0, 0]), Buffer.from("WEBP"), Buffer.from("VP8 ")]);

const STORED_NAME = /^pasted-\d{8}-\d{6}-[a-f0-9]{12}\.(png|jpg|gif|webp)$/;
const dataUrl = (mime, bytes) => `data:${mime};base64,${Buffer.from(bytes).toString("base64")}`;
const storedName = (index = 0) => `pasted-20261217-120000-${index.toString(16).padStart(12, "0")}.png`;
const pngHeader = (width, height) => {
  const bytes = Buffer.alloc(24);
  PNG.copy(bytes);
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  return bytes;
};

async function waitFor(check, description, attempts = 200) {
  for (let attempt = 0; attempt < attempts; attempt++) {
    const value = await check();
    if (value) return value;
    await delay(10);
  }
  throw new Error(`Timed out waiting for ${description}`);
}

/** Create an isolated HOME/workspace/cache and point the process environment at it. */
async function desktopEnvironment(t, model) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "penguin-pasted-")));
  const home = join(root, "home");
  const workspace = join(root, "workspace");
  const cache = join(root, "cache");
  await mkdir(home);
  await mkdir(workspace);
  const previous = { home: process.env.PENGUIN_HOME, cache: process.env.XDG_CACHE_HOME };
  process.env.PENGUIN_HOME = home;
  process.env.XDG_CACHE_HOME = cache;
  t.after(() => {
    if (previous.home === undefined) delete process.env.PENGUIN_HOME;
    else process.env.PENGUIN_HOME = previous.home;
    if (previous.cache === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = previous.cache;
    return rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  if (model) {
    await writeFile(join(home, "penguin.json"), JSON.stringify({
      version: 1,
      model: { provider: "openai-compatible", name: "fixture", baseUrl: model },
    }));
  }
  return { root, home, workspace, cache, pastedDir: join(cache, "code-penguin", "pasted-images") };
}

async function gatedProvider(t) {
  let release;
  let entered;
  const gate = new Promise((resolve) => { release = resolve; });
  const requestSeen = new Promise((resolve) => { entered = resolve; });
  const server = createServer(async (request, response) => {
    for await (const _chunk of request) { /* drain */ }
    entered();
    await gate;
    if (response.destroyed) return;
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
      choices: [{ message: { content: "Done." }, finish_reason: "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 5 },
    }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  return { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, entered: requestSeen, release };
}

test("pasted image signatures must match the declared type and valid image bytes", () => {
  assert.equal(pastedImageType(PNG), "image/png");
  assert.equal(pastedImageType(JPEG), "image/jpeg");
  assert.equal(pastedImageType(GIF89), "image/gif");
  assert.equal(pastedImageType(GIF87), "image/gif");
  assert.equal(pastedImageType(WEBP), "image/webp");
  assert.equal(pastedImageType(Buffer.from("not an image")), undefined);
  assert.equal(pastedImageType(Buffer.from([137, 80, 78, 71])), undefined);

  for (const [mimeType, bytes] of [["image/png", PNG], ["image/jpeg", JPEG], ["image/gif", GIF89], ["image/webp", WEBP]]) {
    const decoded = decodeImageDataUrl(dataUrl(mimeType, bytes));
    assert.equal(decoded.mimeType, mimeType);
    assert.deepEqual(decoded.bytes, bytes);
  }

  const rejects = (value, code) => assert.throws(() => decodeImageDataUrl(value), (error) =>
    error instanceof PastedImageError && error.code === code);

  // Wrong magic, truncated signatures and declared/actual type mismatches.
  rejects(dataUrl("image/png", Buffer.from("not an image at all")), "unsupported_type");
  rejects(dataUrl("image/png", JPEG), "unsupported_type");
  rejects(dataUrl("image/webp", WEBP.subarray(0, 8)), "unsupported_type");
  rejects("https://example.com/image.png", "unsupported_type");
  rejects("data:image/svg+xml;base64,PHN2Zz4=", "unsupported_type");
  rejects("data:image/png;base64,**not-base64**", "unsupported_type");

  // Missing, empty and wrongly typed values.
  rejects(undefined, "invalid");
  rejects(null, "invalid");
  rejects(42, "invalid");
  rejects("data:image/png;base64,", "empty");

  // Base64 payloads clearly over the 10 MiB limit are rejected by the decoder.
  // (The exact boundary is enforced by savePastedImage, which checks decoded bytes.)
  const oversized = Buffer.alloc(PASTED_IMAGE_LIMITS.maxBytes + 3);
  PNG.copy(oversized);
  rejects(dataUrl("image/png", oversized), "too_large");
});

test("savePastedImage writes private files into the cache directory", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "penguin-pasted-save-")));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const directory = join(root, "cache", "code-penguin", "pasted-images");

  const saved = await savePastedImage(PNG, { directory });
  const realDirectory = await realpath(directory);
  assert.equal((await lstat(realDirectory)).mode & 0o777, 0o700);
  assert.equal(saved.path, join(realDirectory, saved.path.split("/").at(-1)));
  assert.match(saved.path.split("/").at(-1), STORED_NAME);
  assert.match(saved.name, /^Pasted image \d{4}-\d{2}-\d{2} \d{2}\.\d{2}\.\d{2}\.png$/);
  assert.equal(saved.kind, "file");
  assert.equal(saved.size, PNG.length);
  assert.equal(saved.mimeType, "image/png");
  const info = await stat(saved.path);
  assert.equal(info.isFile(), true);
  assert.equal(info.mode & 0o777, 0o600);
  assert.deepEqual(await readFile(saved.path), PNG);

  // Every paste is a new file; the extension follows the detected type.
  const second = await savePastedImage(PNG, { directory });
  assert.notEqual(second.path, saved.path);
  const jpeg = await savePastedImage(JPEG, { directory });
  assert.match(jpeg.path, /\.jpg$/);
  assert.equal(jpeg.mimeType, "image/jpeg");
  assert.equal(jpeg.name.endsWith(".jpg"), true);

  for (const [bytes, code] of [[Buffer.alloc(0), "empty"], [Buffer.from("not an image"), "unsupported_type"]]) {
    await assert.rejects(savePastedImage(bytes, { directory }), (error) =>
      error instanceof PastedImageError && error.code === code);
  }
  const oversized = Buffer.alloc(PASTED_IMAGE_LIMITS.maxBytes + 1);
  PNG.copy(oversized);
  await assert.rejects(savePastedImage(oversized, { directory }), (error) =>
    error instanceof PastedImageError && error.code === "too_large");

  // A symlink in place of the storage directory is refused.
  const target = join(root, "target");
  await mkdir(target);
  const link = join(root, "linked");
  await symlink(target, link);
  await assert.rejects(savePastedImage(PNG, { directory: link }), (error) =>
    error instanceof PastedImageError && error.code === "storage");
  assert.deepEqual(await readdir(target), []);

  // Storage location honors an absolute XDG_CACHE_HOME, ignores a relative one.
  assert.equal(pastedImageDirectory({ XDG_CACHE_HOME: "/custom/cache", HOME: "/home/user" }),
    "/custom/cache/code-penguin/pasted-images");
  assert.equal(pastedImageDirectory({ XDG_CACHE_HOME: "relative/cache", HOME: "/home/user" }),
    "/home/user/.cache/code-penguin/pasted-images");
});

test("saving a pasted image prunes expired stored images after the paste", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "penguin-pasted-prune-save-")));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const directory = join(root, "pasted-images");
  await mkdir(directory);
  const now = Date.now();
  const expired = join(directory, storedName(1));
  const fresh = join(directory, storedName(2));
  const unrelated = join(directory, "notes.txt");
  await writeFile(expired, PNG);
  await writeFile(fresh, PNG);
  await writeFile(unrelated, "keep me");
  const old = new Date(now - PASTED_IMAGE_LIMITS.retentionMs - 60_000);
  await utimes(expired, old, old);
  await utimes(unrelated, old, old);
  const recent = new Date(now - 60_000);
  await utimes(fresh, recent, recent);

  const saved = await savePastedImage(PNG, { directory, now: new Date(now) });
  await assert.rejects(stat(expired), { code: "ENOENT" });
  assert.deepEqual(await readFile(fresh), PNG);
  assert.equal(await readFile(unrelated, "utf8"), "keep me");
  assert.deepEqual(await readFile(saved.path), PNG);
});

test("prunePastedImages enforces 14 day retention and the 200 file cap", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "penguin-pasted-prune-")));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const directory = join(root, "pasted-images");
  await mkdir(directory);
  assert.equal(await prunePastedImages({ directory: join(root, "missing") }), 0);

  const now = Date.now();
  const old = new Date(now - PASTED_IMAGE_LIMITS.retentionMs - 1_000);
  const expired = join(directory, storedName(1));
  const keptOld = join(directory, storedName(2));
  const fresh = join(directory, storedName(3));
  const unrelated = join(directory, "README.md");
  for (const file of [expired, keptOld, fresh, unrelated]) await writeFile(file, PNG);
  await utimes(expired, old, old);
  await utimes(keptOld, old, old);
  await utimes(unrelated, old, old);
  const recent = new Date(now - 60_000);
  await utimes(fresh, recent, recent);

  assert.equal(await prunePastedImages({ directory, now, keep: keptOld }), 1);
  await assert.rejects(stat(expired), { code: "ENOENT" });
  assert.deepEqual(await readFile(keptOld), PNG);
  assert.deepEqual(await readFile(fresh), PNG);
  assert.deepEqual(await readFile(unrelated), PNG);

  // 205 fresh files: the oldest five are removed, the newest 200 stay.
  const capped = join(root, "capped");
  await mkdir(capped);
  const files = [];
  for (let index = 0; index < 205; index++) {
    const file = join(capped, storedName(index));
    files.push(file);
    await writeFile(file, PNG);
    const modified = new Date(now - index * 1_000);
    await utimes(file, modified, modified);
  }
  assert.equal(await prunePastedImages({ directory: capped, now }), 5);
  const remaining = await readdir(capped);
  assert.equal(remaining.length, 200);
  for (const [index, file] of files.entries()) {
    const exists = await lstat(file).then(() => true, () => false);
    assert.equal(exists, index < 200, `file ${index} should ${index < 200 ? "remain" : "be pruned"}`);
  }
});

test("saved pasted images validate path, name, size and type checks", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "penguin-pasted-check-")));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const directory = join(root, "pasted-images");
  const saved = await savePastedImage(PNG, { directory });
  assert.equal(await checkPastedImagePath(saved.path, directory), true);

  // Regular files outside the directory are not treated as pasted images.
  const outside = join(root, "outside.png");
  await writeFile(outside, PNG);
  assert.equal(await checkPastedImagePath(outside, directory), false);
  assert.equal(await checkPastedImagePath(saved.path, join(root, "missing")), false);

  const invalid = (file) => assert.rejects(checkPastedImagePath(file, directory), (error) =>
    error instanceof PastedImageError && error.code === "invalid");

  // Forged names or non-image contents inside the directory are rejected.
  const wrongName = join(directory, "notes.png");
  await writeFile(wrongName, PNG);
  await invalid(wrongName);
  const forged = join(directory, storedName(10));
  await writeFile(forged, "not an image");
  await invalid(forged);
  const directoryNamed = join(directory, storedName(11));
  await mkdir(directoryNamed);
  await invalid(directoryNamed);
  const oversized = join(directory, storedName(12));
  const big = Buffer.alloc(PASTED_IMAGE_LIMITS.maxBytes + 1);
  PNG.copy(big);
  await writeFile(oversized, big);
  await invalid(oversized);
});

test("discardPastedImage deletes only stored files in the pasted image directory", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "penguin-pasted-discard-")));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const directory = join(root, "pasted-images");
  const saved = await savePastedImage(PNG, { directory });
  assert.equal(await discardPastedImage(saved.path, directory), true);
  await assert.rejects(stat(saved.path), { code: "ENOENT" });
  assert.equal(await discardPastedImage(saved.path, directory), false);

  const outside = join(root, "outside.png");
  await writeFile(outside, PNG);
  assert.equal(await discardPastedImage(outside, directory), false);
  assert.deepEqual(await readFile(outside), PNG);
  assert.equal(await discardPastedImage(`${directory}/../outside.png`, directory), false);
  assert.deepEqual(await readFile(outside), PNG);

  const wrongName = join(directory, "keep.png");
  await writeFile(wrongName, PNG);
  assert.equal(await discardPastedImage(wrongName, directory), false);
  assert.deepEqual(await readFile(wrongName), PNG);
  // A stored-name file inside the private directory is treated as a pasted image.
  const storedNameFile = join(directory, storedName(20));
  await writeFile(storedNameFile, PNG);
  assert.equal(await discardPastedImage(storedNameFile, directory), true);
  await assert.rejects(stat(storedNameFile), { code: "ENOENT" });

  const nested = join(directory, "nested");
  await mkdir(nested);
  const nestedFile = join(nested, storedName(21));
  await writeFile(nestedFile, PNG);
  assert.equal(await discardPastedImage(nestedFile, directory), false);
  assert.deepEqual(await readFile(nestedFile), PNG);

  const link = join(directory, storedName(22));
  await symlink(outside, link);
  assert.equal(await discardPastedImage(link, directory), false);
  assert.deepEqual(await readFile(outside), PNG);
  assert.equal((await lstat(link)).isSymbolicLink(), true);

  for (const value of [undefined, null, 42, "", "pasted.png", "x".repeat(1025)]) {
    assert.equal(await discardPastedImage(value, directory), false);
  }
});

test("used pasted images become read-only 0400 and discard refuses them", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "penguin-pasted-used-")));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const directory = join(root, "pasted-images");
  const saved = await savePastedImage(PNG, { directory });
  assert.equal((await stat(saved.path)).mode & 0o777, 0o600);

  await markPastedImagesUsed([saved.path, join(root, "outside.png")], directory);
  assert.equal((await stat(saved.path)).mode & 0o777, 0o400);
  assert.equal(await discardPastedImage(saved.path, directory), false);
  assert.deepEqual(await readFile(saved.path), PNG);
  assert.equal((await lstat(saved.path)).isFile(), true);

  // Marking an already used image again is harmless; unused images stay discardable.
  await markPastedImagesUsed([saved.path], directory);
  assert.equal((await stat(saved.path)).mode & 0o777, 0o400);
  const unused = await savePastedImage(JPEG, { directory });
  assert.equal(await discardPastedImage(unused.path, directory), true);
  await assert.rejects(stat(unused.path), { code: "ENOENT" });
});

test("prunePastedImages prunes the oldest pasted images over the 500 MiB quota", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "penguin-pasted-quota-")));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const directory = join(root, "pasted-images");
  await mkdir(directory);
  const now = Date.now();
  // Five 125 MiB sparse files: the newest four fit the 500 MiB cap exactly.
  const size = PASTED_IMAGE_LIMITS.maxTotalBytes / 4;
  const files = [];
  for (let index = 0; index < 5; index++) {
    const file = join(directory, storedName(50 + index));
    files.push(file);
    await writeFile(file, PNG);
    await truncate(file, size);
    const modified = new Date(now - index * 1_000);
    await utimes(file, modified, modified);
  }

  assert.equal(await prunePastedImages({ directory, now }), 1);
  await assert.rejects(stat(files[4]), { code: "ENOENT" });
  for (let index = 0; index < 4; index++) {
    assert.equal((await stat(files[index])).size, size, `file ${index} should remain`);
  }
});

test("prunePastedImages keeps used images 14 days and unused images 3 days", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "penguin-pasted-retention-")));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const directory = join(root, "pasted-images");
  await mkdir(directory);
  const now = Date.now();
  const entries = [
    { index: 1, age: PASTED_IMAGE_LIMITS.unusedRetentionMs + 60_000, used: false, kept: false },
    { index: 2, age: PASTED_IMAGE_LIMITS.unusedRetentionMs + 60_000, used: true, kept: true },
    { index: 3, age: PASTED_IMAGE_LIMITS.unusedRetentionMs - 60_000, used: false, kept: true },
    { index: 4, age: 10 * 24 * 60 * 60 * 1000, used: true, kept: true },
    { index: 5, age: PASTED_IMAGE_LIMITS.retentionMs + 60_000, used: true, kept: false },
  ];
  for (const entry of entries) {
    const file = join(directory, storedName(entry.index));
    entry.file = file;
    await writeFile(file, PNG);
    if (entry.used) await chmod(file, 0o400);
    const modified = new Date(now - entry.age);
    await utimes(file, modified, modified);
  }

  assert.equal(await prunePastedImages({ directory, now }), 2);
  for (const entry of entries) {
    const exists = await lstat(entry.file).then(() => true, () => false);
    assert.equal(exists, entry.kept, `file ${entry.index} should ${entry.kept ? "remain" : "be pruned"}`);
  }
});

test("savePastedImage reads PNG header pixels and rejects over 24 megapixels", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "penguin-pasted-pixels-")));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const directory = join(root, "pasted-images");

  assert.equal(pngDimensions(PNG), undefined);
  assert.deepEqual(pngDimensions(pngHeader(6000, 4000)), { width: 6000, height: 4000 });
  assert.equal(6000 * 4000, PASTED_IMAGE_LIMITS.maxPixels);

  const atLimit = pngHeader(6000, 4000);
  const saved = await savePastedImage(atLimit, { directory });
  assert.deepEqual(await readFile(saved.path), atLimit);

  const before = await readdir(directory);
  for (const [width, height] of [[6001, 4000], [10000, 10000]]) {
    await assert.rejects(savePastedImage(pngHeader(width, height), { directory }), (error) =>
      error instanceof PastedImageError && error.code === "too_large");
  }
  assert.deepEqual(await readdir(directory), before);
});

test("takePastedImageRequest allows 32 requests per minute and refills after the window", () => {
  const start = performance.now();
  for (let index = 0; index < PASTED_IMAGE_LIMITS.requestsPerMinute; index++) {
    assert.equal(takePastedImageRequest(start), true, `request ${index + 1} should be allowed`);
  }
  assert.equal(takePastedImageRequest(start), false);
  assert.equal(takePastedImageRequest(start + 59_999), false);
  assert.equal(takePastedImageRequest(start + 60_000), true);
});

test("desktop pasted image API stores, discards and validates attachments", { timeout: 30_000 }, async (t) => {
  const env = await desktopEnvironment(t, "http://127.0.0.1:9/v1");
  // An expired image is removed by the startup prune.
  const pastedDir = env.pastedDir;
  await mkdir(pastedDir, { recursive: true, mode: 0o700 });
  const startupExpired = join(pastedDir, storedName(30));
  await writeFile(startupExpired, PNG);
  const old = new Date(Date.now() - PASTED_IMAGE_LIMITS.retentionMs - 60_000);
  await utimes(startupExpired, old, old);

  const { url, server } = await startDesktop({ cwd: env.workspace });
  t.after(async () => {
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
  });
  await waitFor(async () => !(await lstat(startupExpired).then(() => true, () => false)), "startup prune");

  const { origin, hash } = new URL(url);
  const headers = { "X-Penguin-Token": hash.slice(1), Origin: origin, "Content-Type": "application/json" };
  const send = (path, method = "GET", data) => fetch(origin + path, { method, headers,
    body: data === undefined ? undefined : JSON.stringify(data) });
  const expectJson = async (path, method, data, status) => {
    const response = await send(path, method, data);
    const text = await response.text();
    assert.equal(response.status, status, `${method} ${path}: ${text}`);
    return text ? JSON.parse(text) : undefined;
  };

  // A valid data URL is stored as a private file and returned as an attachment.
  const created = await expectJson("/api/attachments/pasted-image", "POST", { dataUrl: dataUrl("image/png", PNG) }, 201);
  assert.equal(created.mimeType, "image/png");
  assert.equal(created.size, PNG.length);
  assert.equal(created.attachment.kind, "file");
  assert.equal(created.attachment.path.startsWith(pastedDir + "/"), true);
  assert.match(created.attachment.path.split("/").at(-1), STORED_NAME);
  assert.match(created.attachment.name, /^Pasted image \d{4}-\d{2}-\d{2} \d{2}\.\d{2}\.\d{2}\.png$/);
  assert.equal((await stat(created.attachment.path)).mode & 0o777, 0o600);
  assert.equal((await stat(pastedDir)).mode & 0o777, 0o700);
  assert.deepEqual(await readFile(created.attachment.path), PNG);

  // normalizeSources accepts the stored image as a regular file attachment.
  const accepted = await expectJson("/api/attachments", "POST", {
    attachments: [{ path: created.attachment.path, name: "Renamed", kind: "file" }],
  }, 200);
  assert.equal(accepted.attachments.length, 1);
  assert.equal(accepted.attachments[0].path, created.attachment.path);
  assert.equal(accepted.attachments[0].kind, "file");

  // Invalid payloads are rejected with explicit error codes.
  for (const [dataUrlValue, code] of [
    [dataUrl("image/png", JPEG), "pasted_image_unsupported_type"],
    ["data:image/svg+xml;base64,PHN2Zz4=", "pasted_image_unsupported_type"],
    ["data:image/png;base64,", "pasted_image_empty"],
    [123, "pasted_image_invalid"],
    [undefined, "pasted_image_invalid"],
  ]) {
    const body = await expectJson("/api/attachments/pasted-image", "POST",
      dataUrlValue === undefined ? {} : { dataUrl: dataUrlValue }, 400);
    assert.equal(body.code, code);
  }

  // Decoded images over 10 MiB are 413 pasted_image_too_large; bodies over 14 MiB hit the request limit.
  const oversized = Buffer.alloc(PASTED_IMAGE_LIMITS.maxBytes + 1);
  PNG.copy(oversized);
  const beforeOversized = await readdir(pastedDir);
  const tooLarge = await expectJson("/api/attachments/pasted-image", "POST",
    { dataUrl: dataUrl("image/png", oversized) }, 413);
  assert.equal(tooLarge.code, "pasted_image_too_large");
  assert.deepEqual(await readdir(pastedDir), beforeOversized, "no file is stored for an oversized image");

  const tooBigBody = await expectJson("/api/attachments/pasted-image", "POST",
    { dataUrl: `data:image/png;base64,${"A".repeat(14 * 1024 * 1024)}` }, 413);
  assert.match(tooBigBody.error, /14 MiB/);

  // normalizeSources rejects forged names, bad contents and traversal resolving inside the folder.
  const forged = join(pastedDir, storedName(31));
  await writeFile(forged, "not an image");
  const wrongName = join(pastedDir, "notes.png");
  await writeFile(wrongName, PNG);
  const nested = join(pastedDir, "nested");
  await mkdir(nested);
  for (const path of [forged, wrongName, join(nested, "..", "notes.png")]) {
    const rejected = await expectJson("/api/attachments", "POST", { attachments: [{ path }] }, 400);
    assert.equal(rejected.code, "invalid_pasted_image", path);
  }
  assert.deepEqual(await readFile(wrongName), PNG);

  // A stored-looking file outside the pasted-image directory is an ordinary attachment.
  const outsideDir = join(env.root, "outside");
  await mkdir(outsideDir);
  const outside = join(outsideDir, storedName(32));
  await writeFile(outside, PNG);
  const outsideAccepted = await expectJson("/api/attachments", "POST", { attachments: [{ path: outside }] }, 200);
  assert.equal(outsideAccepted.attachments[0].path, outside);

  // Discard deletes only stored images inside that directory.
  const keep = join(env.root, "keep.txt");
  await writeFile(keep, "keep me");
  assert.deepEqual(await expectJson("/api/attachments/pasted-image/discard", "POST",
    { path: keep }, 200), { discarded: false });
  assert.equal(await readFile(keep, "utf8"), "keep me");
  assert.deepEqual(await expectJson("/api/attachments/pasted-image/discard", "POST",
    { path: `${pastedDir}/../keep.txt` }, 200), { discarded: false });
  assert.deepEqual(await expectJson("/api/attachments/pasted-image/discard", "POST",
    { path: wrongName }, 200), { discarded: false });
  assert.deepEqual(await readFile(wrongName), PNG);
  assert.deepEqual(await expectJson("/api/attachments/pasted-image/discard", "POST", {}, 200), { discarded: false });
  assert.deepEqual(await expectJson("/api/attachments/pasted-image/discard", "POST",
    { path: forged }, 200), { discarded: true });
  await assert.rejects(stat(forged), { code: "ENOENT" });

  const discarded = await expectJson("/api/attachments/pasted-image/discard", "POST",
    { path: created.attachment.path }, 200);
  assert.equal(discarded.discarded, true);
  await assert.rejects(stat(created.attachment.path), { code: "ENOENT" });

  // A new paste also prunes an expired stored image.
  const pasteExpired = join(pastedDir, storedName(33));
  await writeFile(pasteExpired, PNG);
  await utimes(pasteExpired, old, old);
  await expectJson("/api/attachments/pasted-image", "POST", { dataUrl: dataUrl("image/jpeg", JPEG) }, 201);
  await waitFor(async () => !(await lstat(pasteExpired).then(() => true, () => false)), "paste prune");
});

test("desktop pasted image API accepts valid pastes, enforces pixel limit and rate limit, and protects used images", { timeout: 30_000 }, async (t) => {
  const env = await desktopEnvironment(t, "http://127.0.0.1:9/v1");
  // A fresh module instance has an empty per-process paste request window.
  const fresh = await import(`../../dist/desktop/server.mjs?pasted-images-test=${Date.now()}`);
  const { url, server } = await fresh.startDesktop({ cwd: env.workspace });
  t.after(async () => {
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
  });
  const { origin, hash } = new URL(url);
  const headers = { "X-Penguin-Token": hash.slice(1), Origin: origin, "Content-Type": "application/json" };
  const send = (path, method = "GET", data) => fetch(origin + path, { method, headers,
    body: data === undefined ? undefined : JSON.stringify(data) });
  const expectJson = async (path, method, data, status) => {
    const response = await send(path, method, data);
    const text = await response.text();
    assert.equal(response.status, status, `${method} ${path}: ${text}`);
    return text ? JSON.parse(text) : undefined;
  };
  let pasteRequests = 0;
  const paste = (bytes, status) => {
    pasteRequests++;
    return expectJson("/api/attachments/pasted-image", "POST", { dataUrl: dataUrl("image/png", bytes) }, status);
  };

  // A valid paste returns 201 and can be attached through normalizeSources.
  const created = await paste(PNG, 201);
  assert.equal(created.mimeType, "image/png");
  assert.equal(created.size, PNG.length);
  assert.equal(created.attachment.kind, "file");
  assert.equal(created.attachment.path.startsWith(env.pastedDir + "/"), true);
  assert.equal((await stat(created.attachment.path)).mode & 0o777, 0o600);
  const attached = await expectJson("/api/attachments", "POST", {
    attachments: [{ path: created.attachment.path, name: "Pasted", kind: "file" }],
  }, 200);
  assert.equal(attached.attachments.length, 1);
  assert.equal(attached.attachments[0].path, created.attachment.path);

  // Pixel count is read from the PNG header: over 24 MP is rejected and stores nothing.
  const beforePixels = await readdir(env.pastedDir);
  const tooManyPixels = await paste(pngHeader(6000, 4001), 413);
  assert.equal(tooManyPixels.code, "pasted_image_too_large");
  assert.deepEqual(await readdir(env.pastedDir), beforePixels);

  // Saving the image in a conversation makes it 0400, and discard refuses it.
  await expectJson("/api/sessions", "POST", {
    title: "Used pasted image",
    attachments: [{ path: created.attachment.path, name: "Pasted", kind: "file" }],
  }, 201);
  assert.equal((await stat(created.attachment.path)).mode & 0o777, 0o400);
  assert.deepEqual(await expectJson("/api/attachments/pasted-image/discard", "POST",
    { path: created.attachment.path }, 200), { discarded: false });
  assert.deepEqual(await readFile(created.attachment.path), PNG);

  // After 32 requests in this process, the next one is 429 before the body is read.
  while (pasteRequests < PASTED_IMAGE_LIMITS.requestsPerMinute) {
    await paste(PNG, 201);
  }
  const limited = await paste(PNG, 429);
  assert.equal(limited.code, "pasted_image_rate_limited");
  assert.equal(limited.details.limit, PASTED_IMAGE_LIMITS.requestsPerMinute);
  assert.equal(pasteRequests, PASTED_IMAGE_LIMITS.requestsPerMinute + 1);

  // The 429 is decided before reading the body: a declared body far over the
  // 14 MiB route limit still gets 429 immediately, even when no bytes are sent.
  const limitedBeforeBody = await new Promise((resolve, reject) => {
    let timer;
    const request = httpRequest(origin + "/api/attachments/pasted-image", {
      method: "POST",
      headers: { ...headers, "Content-Length": String(20 * 1024 * 1024) },
    }, (response) => {
      let text = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => { text += chunk; });
      response.on("end", () => {
        clearTimeout(timer);
        request.destroy();
        resolve({ status: response.statusCode, body: text ? JSON.parse(text) : undefined });
      });
    });
    request.on("error", (error) => { clearTimeout(timer); reject(error); });
    timer = setTimeout(() => { request.destroy(new Error("timed out waiting for 429 before request body")); }, 2_000);
    request.flushHeaders();
  });
  assert.equal(limitedBeforeBody.status, 429);
  assert.equal(limitedBeforeBody.body.code, "pasted_image_rate_limited");
});

test("POST /api/steer rejects attachments while a run is active", { timeout: 30_000 }, async (t) => {
  const provider = await gatedProvider(t);
  const env = await desktopEnvironment(t, provider.baseUrl);
  const { url, server } = await startDesktop({ cwd: env.workspace });
  t.after(async () => {
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
  });
  const { origin, hash } = new URL(url);
  const headers = { "X-Penguin-Token": hash.slice(1), Origin: origin, "Content-Type": "application/json" };
  const send = (path, method = "GET", data) => fetch(origin + path, { method, headers,
    body: data === undefined ? undefined : JSON.stringify(data) });
  const expectJson = async (path, method, data, status) => {
    const response = await send(path, method, data);
    const text = await response.text();
    assert.equal(response.status, status, `${method} ${path}: ${text}`);
    return text ? JSON.parse(text) : undefined;
  };

  // Missing run: attachment validation still wins over the run lookup.
  const missing = await expectJson("/api/steer", "POST",
    { id: "missing", text: "hello", attachments: [{ path: "/tmp/example.png" }] }, 400);
  assert.equal(missing.code, "guidance_attachments_unsupported");
  const missingEmpty = await expectJson("/api/steer", "POST",
    { id: "missing", text: "hello", attachments: [] }, 409);
  assert.equal(missingEmpty.code, "run_ended");

  const response = await send("/api/run", "POST", { prompt: "hold for guidance" });
  assert.equal(response.status, 200);
  const events = [];
  let started;
  const runDone = (async () => {
    let buffer = "";
    for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
      buffer += chunk;
      const lines = buffer.split("\n");
      buffer = lines.pop();
      for (const line of lines) {
        if (!line.trim()) continue;
        const event = JSON.parse(line);
        events.push(event);
        if (event.type === "started") started = event.data;
      }
    }
    return events;
  })();
  await waitFor(() => started, "run started");
  await provider.entered;

  const withAttachment = await expectJson("/api/steer", "POST",
    { id: started.id, text: "regard this screenshot", attachments: [{ path: "/tmp/example.png" }] }, 400);
  assert.equal(withAttachment.code, "guidance_attachments_unsupported");
  assert.match(withAttachment.error, /attachments/i);

  const withoutAttachment = await expectJson("/api/steer", "POST",
    { id: started.id, text: "still text only" }, 200);
  assert.equal(withoutAttachment.steered, true);
  provider.release();
  await runDone;
  assert.equal(events.at(-1).type, "finished");
  assert.equal(events.some(({ type, data }) => type === "guidance" && data.text === "regard this screenshot"), false);
  assert.ok(events.some(({ type, data }) => type === "guidance" && data.text === "still text only"));
});
