import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { startDesktop } from "../../dist/desktop/server.mjs";

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "penguin-theme-import-"));
  const previous = process.env.PENGUIN_HOME;
  process.env.PENGUIN_HOME = join(root, "state");
  const workspace = join(root, "project");
  await mkdir(process.env.PENGUIN_HOME);
  await mkdir(workspace);
  t.after(async () => {
    if (previous === undefined) delete process.env.PENGUIN_HOME;
    else process.env.PENGUIN_HOME = previous;
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const { url, server } = await startDesktop({ cwd: workspace });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const { origin, hash } = new URL(url);
  const headers = { "X-Penguin-Token": hash.slice(1), Origin: origin, "Content-Type": "application/json" };
  const call = async (path, method = "GET", body) => {
    const response = await fetch(origin + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  };
  return { home: process.env.PENGUIN_HOME, call };
}

test("the theme import route accepts Penguin and T3 JSON, returns notes and imports variants as two themes", { timeout: 30_000 }, async (t) => {
  const { home, call } = await fixture(t);

  // Native Penguin input keeps its response shape plus format/notes/themes.
  const penguin = { id: "native-one", name: "Native One", appearance: "dark",
    seeds: { background: "#101018", surface: "#1a1a28", accent: "#ff79c6" } };
  const native = await call("/api/themes/import", "POST", { data: penguin });
  assert.equal(native.status, 201);
  assert.equal(native.body.format, "penguin");
  assert.deepEqual(native.body.notes, []);
  assert.equal(native.body.theme.id, "native-one");
  assert.equal(native.body.themes.length, 1);
  assert.equal(native.body.themes[0].id, "native-one");
  assert.equal(native.body.theme.installed, true);

  // T3 JSON with CSS and variants installs both themes and returns notes.
  const t3 = {
    version: 1, name: "Rosewood", appearance: "dark",
    colors: { canvas: "#101018", surface: "#1a1a28", text: "#f2f2fa", accent: "#ff79c6", sidebar: "oklch(0.2 0.03 280)" },
    variants: { light: { canvas: "#fffafd", surface: "#ffffff", text: "#22121c", accent: "#b00055" } },
    css: "@import url(https://example.invalid/theme.css);",
    collection: { id: "rosewood", label: "Rosewood" },
  };
  const imported = await call("/api/themes/import", "POST", { data: JSON.stringify(t3) });
  assert.equal(imported.status, 201, JSON.stringify(imported.body));
  assert.equal(imported.body.format, "t3");
  assert.equal(imported.body.theme.id, "rosewood");
  assert.deepEqual(imported.body.themes.map((theme) => theme.id), ["rosewood", "rosewood-light"]);
  assert.ok(imported.body.notes.includes("Custom CSS is not imported: Penguin themes are data only."));
  assert.ok(imported.body.notes.includes("Collection metadata is not imported."));
  assert.ok(imported.body.notes.some((note) => note.includes("rosewood-light")));
  const list = await call("/api/themes");
  const rosewood = list.body.themes.find((theme) => theme.id === "rosewood");
  const light = list.body.themes.find((theme) => theme.id === "rosewood-light");
  assert.equal(rosewood.installed, true);
  assert.equal(light.installed, true);
  assert.equal(light.appearance, "light");

  // Stored files are plain Penguin themes with no CSS.
  const darkFile = await readFile(join(home, "themes", "rosewood.json"), "utf8");
  assert.ok(!darkFile.includes("example.invalid"));
  assert.equal(JSON.parse(darkFile).seeds.accent, "#ff79c6");

  // A T3 variant that conflicts with an existing id fails before either theme is written.
  const blocker = { id: "dup-light", name: "Blocker", appearance: "light",
    seeds: { background: "#ffffff", surface: "#ffffff", accent: "#0055aa" } };
  assert.equal((await call("/api/themes/import", "POST", { data: blocker })).status, 201);
  const conflict = await call("/api/themes/import", "POST", { data: {
    version: 1, name: "Dup", appearance: "dark",
    colors: { canvas: "#101018", accent: "#ff79c6" },
    variants: { light: { canvas: "#ffffff", accent: "#0055aa" } },
  } });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.code, "theme_exists");
  assert.equal((await call("/api/themes")).body.themes.some((theme) => theme.id === "dup"), false);

  // Invalid JSON, invalid fields and oversized input map to the existing error codes.
  const invalidJson = await call("/api/themes/import", "POST", { data: "{not json" });
  assert.equal(invalidJson.status, 400);
  assert.equal(invalidJson.body.code, "invalid_theme");
  assert.equal(invalidJson.body.error, "The theme is not valid JSON.");

  const invalidColor = await call("/api/themes/import", "POST", { data: {
    version: 1, name: "No Background", appearance: "dark",
    colors: { canvas: "var(--canvas)", accent: "#ff79c6" },
  } });
  assert.equal(invalidColor.status, 400);
  assert.equal(invalidColor.body.code, "invalid_theme");
  assert.equal(invalidColor.body.details.field, "colors.canvas");

  const tooLarge = await call("/api/themes/import", "POST", { data: "x".repeat(300 * 1024) });
  assert.equal(tooLarge.status, 413);
  assert.equal(tooLarge.body.code, "theme_too_large");
  assert.equal(tooLarge.body.details.limit, 256 * 1024);
});
