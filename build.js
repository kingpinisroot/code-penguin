// PENGUIN: build script that bundles the TypeScript CLI into a single ESM file.
import * as esbuild from "esbuild";
import { copyFile, mkdir, writeFile } from "node:fs/promises";
import { statSync } from "node:fs";
import { dirname } from "node:path";

const OUTFILE = "dist/penguin.mjs";
const options = {
  entryPoints: ["src/cli.ts"],
  outfile: OUTFILE,
  platform: "node",
  target: "node20",
  format: "esm",
  bundle: true,
  sourcemap: true,
  banner: { js: "#!/usr/bin/env node" },
  logLevel: "info",
  write: false,
};

const desktopOptions = {
  entryPoints: [
    "src/desktop/server.ts",
    "src/desktop/index.html",
    "src/desktop/style.css",
    { in: "src/desktop/icons/256.png", out: "256" },
    "src/desktop/brave.svg",
    "src/desktop/provider-logos/github.svg",
    "src/desktop/provider-logos/googledrive.svg",
    "src/desktop/provider-logos/postgresql.svg",
    "src/desktop/provider-logos/linear.svg",
    "src/desktop/provider-logos/notion.svg",
    "src/desktop/provider-logos/sentry.svg",
    "src/desktop/provider-logos/googlechrome.svg",
    "src/desktop/plugin-logos/egm.svg",
    "src/desktop/plugin-logos/git-commit.svg",
    "src/desktop/plugin-logos/code-review.svg",
    "src/desktop/plugin-logos/pr-review.svg",
    "src/desktop/plugin-logos/feature-dev.svg",
    "src/desktop/plugin-logos/security.svg",
    "src/desktop/plugin-logos/frontend-design.svg",
    "src/desktop/plugin-logos/plugin-dev.svg",
    "src/desktop/plugin-logos/claude-plugin.svg",
  ],
  outdir: "dist/desktop",
  outExtension: { ".js": ".mjs" },
  loader: { ".html": "copy", ".css": "copy", ".svg": "copy", ".png": "copy" },
  platform: "node",
  target: "node20",
  format: "esm",
  bundle: true,
  sourcemap: true,
};
const rendererOptions = {
  entryPoints: ["src/desktop/app.js"],
  outfile: "dist/desktop/app.mjs",
  platform: "browser",
  target: "chrome130",
  format: "esm",
  bundle: true,
};

await mkdir("dist/desktop", { recursive: true });
for (const font of ["geist", "geist-mono"]) {
  await copyFile(
    `node_modules/@fontsource-variable/${font}/files/${font}-latin-wght-normal.woff2`,
    `dist/desktop/${font}.woff2`,
  );
}

async function emit(result) {
  for (const file of result.outputFiles ?? []) {
    await mkdir(dirname(file.path), { recursive: true });
    await writeFile(file.path, file.text);
  }
  console.log(`penguin: built ${OUTFILE} (${statSync(OUTFILE).size} bytes)`);
}

if (process.argv.includes("--watch")) {
  const context = await esbuild.context({
    ...options,
    plugins: [
      {
        name: "penguin-emit",
        setup(build) {
          build.onEnd(async (result) => {
            if (result.errors.length === 0 && result.outputFiles) {
              await emit(result);
            }
          });
        },
      },
    ],
  });
  await context.watch();
  await (await esbuild.context(desktopOptions)).watch();
  await (await esbuild.context(rendererOptions)).watch();
  console.log("penguin: watching for changes...");
} else {
  const result = await esbuild.build(options);
  await emit(result);
  await Promise.all([esbuild.build(desktopOptions), esbuild.build(rendererOptions)]);
}
