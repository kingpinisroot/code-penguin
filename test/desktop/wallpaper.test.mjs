import assert from "node:assert/strict";
import { mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { parseShortcuts, ShortcutStore } from "../../src/desktop/shortcuts.ts";
import { extractWallpaper, sniffImage, WallpaperStore } from "../../src/desktop/wallpaper.ts";

// A 1×1 PNG.
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

test("the first embedded image is taken from a data URL, T3 theme JSON or CSS", () => {
  assert.equal(extractWallpaper(`data:image/png;base64,${PNG}`).type, "image/png");
  // JSON escapes "/" as "\/".
  const theme = JSON.stringify({ name: "T3", css: `body { background: url("data:image/png;base64,${PNG}") center / cover; }` }).replaceAll("/", "\\/");
  assert.equal(extractWallpaper(theme).image.length, Buffer.from(PNG, "base64").length);
  const wrapped = `.app{background-image:url(data:image/png;base64,${PNG.slice(0, 20)}\\\n${PNG.slice(20)})}`;
  assert.equal(extractWallpaper(wrapped).type, "image/png");
});

test("SVG, other files and lying types are refused", () => {
  const code = (expected) => (error) => error.code === expected;
  assert.throws(() => extractWallpaper("body { color: red }"), code("no_image"));
  assert.throws(() => extractWallpaper(`data:image/svg+xml;base64,${Buffer.from("<svg onload='x'/>").toString("base64")}`), code("no_image"));
  assert.throws(() => extractWallpaper(`data:image/png;base64,${Buffer.from("<svg onload='x'/>").toString("base64")}`), code("unsupported_image"));
  assert.throws(() => extractWallpaper(`data:image/jpeg;base64,${"A".repeat(15 * 1024 * 1024)}`), code("too_large"));
  assert.equal(sniffImage(Buffer.from("GIF89a....")), "image/gif");
  assert.equal(sniffImage(Buffer.from("RIFF\0\0\0\0WEBPVP8 ")), "image/webp");
  assert.equal(sniffImage(Buffer.from("<?xml version")), undefined);
});

test("the wallpaper store keeps one checked image with dim and blur", async (t) => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "penguin-wallpaper-")));
  t.after(() => rm(home, { recursive: true, force: true }));
  const store = new WallpaperStore(home);
  assert.equal(await store.get(), null);
  await assert.rejects(store.update({ dim: 10 }), (error) => error.code === "not_found");
  const state = await store.set(`data:image/png;base64,${PNG}`);
  assert.deepEqual({ ...state, version: undefined }, { enabled: true, dim: 40, blur: 0, type: "image/png", bytes: 70, version: undefined });
  assert.equal((await store.image()).type, "image/png");
  assert.deepEqual(await store.update({ dim: 70, blur: 12, enabled: false }), { ...state, dim: 70, blur: 12, enabled: false });
  await assert.rejects(store.update({ dim: 95 }), (error) => error.code === "invalid_parameter");
  await assert.rejects(store.update({ blur: "5" }), (error) => error.code === "invalid_parameter");
  assert.deepEqual((await readdir(join(home, "wallpaper"))).sort(), ["image", "wallpaper.json"]);
  await store.remove();
  assert.equal(await store.get(), null);
  assert.equal(await store.image(), undefined);
});

test("shortcut overrides are checked for shape and stored", async (t) => {
  assert.deepEqual(parseShortcuts({ sidebar: "Mod+Shift+b", search: null }), { sidebar: "Mod+Shift+b" });
  for (const bad of [{ sidebar: "Ctrl+B" }, { sidebar: "Mod+ " }, { "../x": "Mod+b" }, { sidebar: 5 }, []]) {
    assert.throws(() => parseShortcuts(bad), (error) => error.code === "invalid_parameter", JSON.stringify(bad));
  }
  assert.throws(() => parseShortcuts(Object.fromEntries(Array.from({ length: 65 }, (_, index) => [`k${index}`, "Mod+k"]))));
  const home = await realpath(await mkdtemp(join(tmpdir(), "penguin-shortcuts-")));
  t.after(() => rm(home, { recursive: true, force: true }));
  const store = new ShortcutStore(home);
  assert.deepEqual(await store.get(), {});
  await store.set({ quickOpen: "Mod+Shift+p" });
  assert.deepEqual(await new ShortcutStore(home).get(), { quickOpen: "Mod+Shift+p" });
});

test("wallpaper and shortcut routes need the token and serve only the checked image", { timeout: 30_000 }, async (t) => {
  const { startDesktop } = await import("../../dist/desktop/server.mjs");
  const root = await realpath(await mkdtemp(join(tmpdir(), "penguin-wallpaper-routes-")));
  const previous = process.env.PENGUIN_HOME;
  process.env.PENGUIN_HOME = join(root, "home");
  t.after(async () => {
    if (previous === undefined) delete process.env.PENGUIN_HOME; else process.env.PENGUIN_HOME = previous;
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const { url, server } = await startDesktop({ cwd: root });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const { origin, hash } = new URL(url);
  const headers = { "X-Penguin-Token": hash.slice(1), Origin: origin, "Content-Type": "application/json" };
  const call = (path, method = "GET", body) => fetch(origin + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });

  assert.equal((await fetch(origin + "/api/wallpaper/image")).status, 401);
  assert.equal((await call("/api/wallpaper/image")).status, 404);
  assert.equal((await (await call("/api/wallpaper", "PUT", { input: "body{}" })).json()).code, "no_image");
  const set = await (await call("/api/wallpaper", "PUT", { input: JSON.stringify({ css: `url(data:image/png;base64,${PNG})` }) })).json();
  assert.equal(set.wallpaper.type, "image/png");
  const image = await call(`/api/wallpaper/image?v=${set.wallpaper.version}`);
  assert.equal(image.status, 200);
  assert.equal(image.headers.get("content-type"), "image/png");
  assert.equal(image.headers.get("x-content-type-options"), "nosniff");
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), Buffer.from(PNG, "base64"));
  assert.equal((await (await call("/api/wallpaper", "PATCH", { dim: 20 })).json()).wallpaper.dim, 20);
  assert.equal((await (await call("/api/wallpaper")).json()).wallpaper.dim, 20);
  assert.equal((await (await call("/api/wallpaper", "DELETE")).json()).wallpaper, null);

  assert.deepEqual((await (await call("/api/shortcuts")).json()).bindings, {});
  assert.deepEqual((await (await call("/api/shortcuts", "PUT", { bindings: { sidebar: "Mod+Shift+b" } })).json()).bindings, { sidebar: "Mod+Shift+b" });
  assert.equal((await call("/api/shortcuts", "PUT", { bindings: { sidebar: "Ctrl+B" } })).status, 400);
});

test("AVIF is recognised by a compatible brand too", () => {
  const box = Buffer.alloc(24);
  box.writeUInt32BE(24, 0);
  box.write("ftypmif1", 4, "latin1");
  box.write("\0\0\0\0mif1avif", 12, "latin1");
  assert.equal(sniffImage(box), "image/avif");
  const heic = Buffer.from(box);
  heic.write("heic", 20, "latin1");
  assert.equal(sniffImage(heic), undefined);
});
