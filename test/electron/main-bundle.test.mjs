import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { isBuiltin } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { build } from "esbuild";

const root = fileURLToPath(new URL("../../", import.meta.url));
const bundle = "dist/electron/main.mjs";

test("the Electron main bundle loads only Electron, Node and the built server and CLI", async () => {
  await promisify(execFile)(process.execPath, ["--check", bundle], { cwd: root });
  // Linking the built files fails for every imported name that server.mjs or penguin.mjs does not export.
  const { metafile } = await build({
    absWorkingDir: root, entryPoints: [bundle], bundle: true, write: false, metafile: true,
    platform: "node", format: "esm", external: ["electron", "node-pty"], logLevel: "silent",
  });
  const imports = metafile.inputs[bundle].imports.map(({ path }) => path).filter(path => !isBuiltin(path));
  assert.deepEqual([...new Set(imports)].sort(), ["dist/desktop/server.mjs", "dist/penguin.mjs", "electron"]);
});

test("the Electron main bundle holds no code from outside src/electron", async () => {
  const { sources } = JSON.parse(await readFile(join(root, `${bundle}.map`), "utf8"));
  assert.ok(sources.includes("../../src/electron/main.ts"));
  assert.deepEqual(sources.filter(source => !source.startsWith("../../src/electron/")), []);
});
