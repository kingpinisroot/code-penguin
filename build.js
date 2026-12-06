// PENGUIN: build script that bundles the TypeScript CLI into a single ESM file.
import * as esbuild from "esbuild";
import { copyFile, mkdir, writeFile } from "node:fs/promises";
import { statSync } from "node:fs";
import { dirname } from "node:path";

const OUTFILE = "dist/penguin.mjs";
const FOOTER = "export { main, parseArgs };";

const options = {
  entryPoints: ["src/cli.ts"],
  outfile: OUTFILE,
  platform: "node",
  target: "node20",
  format: "esm",
  bundle: true,
  sourcemap: true,
  banner: { js: "#!/usr/bin/env node" },
  footer: { js: FOOTER },
  logLevel: "info",
  write: false,
};

const desktopOptions = {
  entryPoints: [
    "src/desktop/server.ts",
    "src/desktop/index.html",
    "src/desktop/style.css",
    "src/desktop/penguin.svg",
    "src/desktop/brave.svg",
  ],
  outdir: "dist/desktop",
  outExtension: { ".js": ".mjs" },
  loader: { ".html": "copy", ".css": "copy", ".svg": "copy" },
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

// esbuild emits its own export clause for the entry module. The footer below
// deliberately re-exports the stable public names, so drop the generated
// clause immediately before the footer. Do not hard-code esbuild's formatting:
// it changed from a multi-line list to different spacing across versions.
function dropDuplicateExports(text) {
  const footer = "export { main, parseArgs };";
  const footerAt = text.lastIndexOf(footer);
  if (footerAt < 0) return text;
  const before = text
    .slice(0, footerAt)
    .replace(/\nexport\s*\{[\s\S]*?\};\s*$/, "\n");
  return before + footer + text.slice(footerAt + footer.length);
}

async function emit(result) {
  for (const file of result.outputFiles ?? []) {
    const text = file.path.endsWith(".mjs")
      ? dropDuplicateExports(file.text)
      : file.text;
    await mkdir(dirname(file.path), { recursive: true });
    await writeFile(file.path, text);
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
