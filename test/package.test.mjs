import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const DESKTOP_TOP_LEVEL = [
  "256.png", "app.mjs", "brave.svg", "dictation-recorder.mjs", "dictation-worker.mjs",
  "geist-mono.woff2", "geist.woff2", "index.html", "server.mjs", "style.css",
];
const LOGO_DIRS = ["provider-logos", "plugin-logos"];
const INTERNAL_DOCS = ["docs/ASTRA_HANDOFF_SLICE_A.md", "docs/BACKEND_0.2.4.md"];

test("the npm package contains no source maps, stale desktop files or internal notes", { timeout: 60_000 }, () => {
  const packed = spawnSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], {
    cwd: ROOT, encoding: "utf8", timeout: 50_000,
    env: { ...process.env, NO_UPDATE_NOTIFIER: "1", npm_config_update_notifier: "false" },
  });
  assert.equal(packed.status, 0, `npm pack --dry-run failed\nstdout:\n${packed.stdout}\nstderr:\n${packed.stderr}`);
  // npm 11 prints an array, npm 12 an object keyed by package name.
  const [pack] = Object.values(JSON.parse(packed.stdout));
  const paths = pack.files.map((file) => file.path);

  const maps = paths.filter((path) => path.endsWith(".map"));
  assert.deepEqual(maps, [], `source maps must not be published: ${maps.join(", ")}`);

  const expectedDesktop = new Set(DESKTOP_TOP_LEVEL);
  for (const dir of LOGO_DIRS) {
    for (const name of readdirSync(join(ROOT, "src", "desktop", dir))) {
      if (name.endsWith(".svg")) expectedDesktop.add(`${dir}/${name}`);
    }
  }
  const desktop = paths.filter((path) => path.startsWith("dist/desktop/"))
    .map((path) => path.slice("dist/desktop/".length));
  const unexpected = desktop.filter((path) => !expectedDesktop.has(path));
  assert.deepEqual(unexpected, [], `stale or unexpected files in dist/desktop: ${unexpected.join(", ")}`);

  for (const internal of INTERNAL_DOCS) {
    assert.ok(!paths.includes(internal), `${internal} is an internal note and must not be published`);
  }
  for (const forbidden of ["dist/penguin.mjs", "dist/desktop/server.mjs", "bin/penguin.js"]) {
    assert.ok(paths.includes(forbidden), `${forbidden} is missing from the package`);
  }
  for (const path of paths) {
    assert.doesNotMatch(path, /^(site|\.local|\.github)\//, `must not be published: ${path}`);
  }
});
