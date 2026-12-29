import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { killableEnv } from "./fixtures/childProcess.mjs";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const DESKTOP_TOP_LEVEL = [
  "256.png", "app.mjs", "brave.svg", "dictation-recorder.mjs", "dictation-worker.mjs",
  "geist-mono.woff2", "geist.woff2", "index.html", "server.mjs", "style.css",
];
const LOGO_DIRS = ["provider-logos", "plugin-logos"];
const INTERNAL_DOCS = [
  "docs/ASTRA_HANDOFF_SLICE_A.md",
  "docs/BACKEND_0.2.4.md",
  "docs/research/feature-matrix.md",
];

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
    assert.doesNotMatch(path, /^(site|\.local|\.github|docs\/research)\/|HANDOFF/i, `must not be published: ${path}`);
  }
});

test("the test preload keeps the desktop bundle's source map for coverage", { timeout: 60_000 }, () => {
  const preload = join(ROOT, "test", "fixtures", "preserve-source-maps.mjs");
  const script = `
    import { findSourceMap } from "node:module";
    import { fileURLToPath, pathToFileURL } from "node:url";
    const file = pathToFileURL(process.cwd() + "/dist/desktop/server.mjs").href;
    await import(file);
    const map = findSourceMap(fileURLToPath(file));
    console.log(map?.payload.sources.join("\\n") ?? "");
  `;
  const result = spawnSync(process.execPath, ["--enable-source-maps", "--import", "tsx", "--import", preload,
    "--input-type=module", "--eval", script], { cwd: ROOT, env: killableEnv(), encoding: "utf8", timeout: 50_000 });
  assert.equal(result.status, 0, `preload check failed\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
  assert.match(result.stdout, /\/src\/desktop\/server\.ts\b/);
  assert.doesNotMatch(result.stdout, /\/dist\/desktop\/server\.mjs\b/);
});
