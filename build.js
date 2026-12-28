// PENGUIN: build script that bundles the TypeScript CLI into a single ESM file.
import * as esbuild from "esbuild";
import { copyFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { statSync } from "node:fs";
import { dirname, resolve, sep } from "node:path";
import { bundleScanWorkerPlugin } from "./scripts/bundle-scan-worker.js";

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
  plugins: [bundleScanWorkerPlugin],
};

function resolveDesktopAsset(baseDir, relPath) {
  const full = resolve(baseDir, relPath);
  if (full !== baseDir && !full.startsWith(`${baseDir}${sep}`)) {
    throw new Error(`desktop asset path escapes ${baseDir}: ${relPath}`);
  }
  return full;
}

const desktopAssetsPlugin = {
  name: "desktop-assets",
  setup(build) {
    build.onLoad({ filter: /[\\/]src[\\/]desktop[\\/]style\.css$/ }, async (args) => {
      const dir = dirname(args.path);
      const manifest = await readFile(args.path, "utf8");
      const watchFiles = [args.path];
      const parts = [];
      for (const line of manifest.split("\n")) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const match = line.match(/^\s*@import\s+"(\.\/[^"]+)";\s*$/);
        if (match) {
          const partPath = resolveDesktopAsset(dir, match[1]);
          watchFiles.push(partPath);
          const content = await readFile(partPath, "utf8");
          parts.push(content.endsWith("\n") ? content.slice(0, -1) : content);
        } else if (trimmed.startsWith("@import")) {
          throw new Error(`unsupported @import in ${args.path}: ${line}`);
        } else {
          parts.push(line);
        }
      }
      return { contents: `${parts.join("\n\n")}\n`, loader: "copy", watchFiles };
    });
    build.onLoad({ filter: /[\\/]src[\\/]desktop[\\/]index\.html$/ }, async (args) => {
      const dir = dirname(args.path);
      const html = await readFile(args.path, "utf8");
      const watchFiles = [args.path];
      const out = [];
      for (const line of html.split("\n")) {
        const match = line.match(/^[ \t]*<!--\s*@include\s+([^\s]+)\s*-->[ \t]*$/);
        if (match) {
          const partPath = resolveDesktopAsset(dir, match[1]);
          watchFiles.push(partPath);
          const content = await readFile(partPath, "utf8");
          out.push(content.endsWith("\n") ? content.slice(0, -1) : content);
        } else {
          out.push(line);
        }
      }
      return { contents: out.join("\n"), loader: "copy", watchFiles };
    });
  },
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
    "src/desktop/provider-logos/filesystem.svg",
    "src/desktop/provider-logos/playwright.svg",
    "src/desktop/provider-logos/slack.svg",
    "src/desktop/provider-logos/memory.svg",
    "src/desktop/provider-logos/sequential-thinking.svg",
    "src/desktop/provider-logos/higgsfield.svg",
    "src/desktop/provider-logos/elevenlabs.svg",
    "src/desktop/provider-logos/figma.svg",
    "src/desktop/provider-logos/cloudflare.svg",
    "src/desktop/provider-logos/vercel.svg",
    "src/desktop/provider-logos/firecrawl.svg",
    "src/desktop/provider-logos/exa.svg",
    "src/desktop/provider-logos/tavily.svg",
    "src/desktop/provider-logos/context7.svg",
    "src/desktop/provider-logos/stripe.svg",
    "src/desktop/provider-logos/posthog.svg",
    "src/desktop/provider-logos/supabase.svg",
    "src/desktop/provider-logos/neon.svg",
    "src/desktop/provider-logos/huggingface.svg",
    "src/desktop/provider-logos/atlassian.svg",
    "src/desktop/plugin-logos/egm.svg",
    "src/desktop/plugin-logos/superpowers.svg",
    "src/desktop/plugin-logos/git-commit.svg",
    "src/desktop/plugin-logos/code-review.svg",
    "src/desktop/plugin-logos/pr-review.svg",
    "src/desktop/plugin-logos/feature-dev.svg",
    "src/desktop/plugin-logos/security.svg",
    "src/desktop/plugin-logos/claude-security.svg",
    "src/desktop/plugin-logos/code-simplifier.svg",
    "src/desktop/plugin-logos/claude-md.svg",
    "src/desktop/plugin-logos/code-setup.svg",
    "src/desktop/plugin-logos/hookify.svg",
    "src/desktop/plugin-logos/mcp-dev.svg",
    "src/desktop/plugin-logos/frontend-design.svg",
    "src/desktop/plugin-logos/playground.svg",
    "src/desktop/plugin-logos/ralph-loop.svg",
    "src/desktop/plugin-logos/modernize.svg",
    "src/desktop/plugin-logos/plugin-dev.svg",
    "src/desktop/plugin-logos/web-apps.svg",
    "src/desktop/plugin-logos/data-viz.svg",
    "src/desktop/plugin-logos/game-studio.svg",
    "src/desktop/plugin-logos/skill-creator.svg",
    "src/desktop/plugin-logos/math-olympiad.svg",
    "src/desktop/plugin-logos/remotion.svg",
    "src/desktop/plugin-logos/hyperframes.svg",
    "src/desktop/plugin-logos/mobile-apps.svg",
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
  // The terminal's PTY is a native module: it loads from node_modules at run time.
  external: ["node-pty"],
  plugins: [desktopAssetsPlugin, bundleScanWorkerPlugin],
};
// Runs in its own process. The speech library loads native files, so it stays a package.
const dictationOptions = {
  entryPoints: ["src/dictation/worker.ts"],
  outfile: "dist/desktop/dictation-worker.mjs",
  platform: "node",
  target: "node22",
  format: "esm",
  bundle: true,
  external: ["transcribe-cpp"],
};
const rendererOptions = {
  // An AudioWorklet loads from its own address, so it cannot be part of app.mjs.
  entryPoints: { app: "src/desktop/app.ts", "dictation-recorder": "src/desktop/dictation-recorder.ts" },
  outdir: "dist/desktop",
  outExtension: { ".js": ".mjs" },
  platform: "browser",
  target: "chrome130",
  format: "esm",
  bundle: true,
};
// The Electron main process loads the server and CLI bundles built above, so it
// shares their module state instead of carrying a second copy. Their paths are
// relative to its own output, dist/electron/main.mjs.
const builtModules = new Map([
  [resolve("src/desktop/server.ts"), "../desktop/server.mjs"],
  [resolve("src/cli.ts"), "../penguin.mjs"],
]);
const builtModulesPlugin = {
  name: "built-modules",
  setup(build) {
    build.onResolve({ filter: /^\.\.\// }, ({ path, resolveDir }) => {
      const built = builtModules.get(resolve(resolveDir, path.replace(/\.js$/, ".ts")));
      if (built) return { path: built, external: true };
      return { errors: [{ text: `"${path}" would be copied into the Electron main bundle. Import the value from ../desktop/server.js or ../cli.js, or use import type.` }] };
    });
  },
};
const electronMainOptions = {
  entryPoints: ["src/electron/main.ts"],
  outfile: "dist/electron/main.mjs",
  platform: "node",
  target: "node20",
  format: "esm",
  bundle: true,
  sourcemap: true,
  external: ["electron"],
  plugins: [builtModulesPlugin],
};
// Electron's main window loads this. A sandboxed preload must be one CommonJS file.
const preloadOptions = {
  entryPoints: ["src/electron/preload.ts"],
  outfile: "dist/electron/preload.cjs",
  platform: "node",
  target: "chrome130",
  format: "cjs",
  bundle: true,
  external: ["electron"],
};

// Start from a clean generated output so files from an older build do not linger in the package.
// dist/packages holds finished packages and is never touched here.
await Promise.all([
  rm("dist/desktop", { recursive: true, force: true }),
  rm("dist/electron", { recursive: true, force: true }),
]);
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
      ...options.plugins,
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
  await (await esbuild.context(dictationOptions)).watch();
  await (await esbuild.context(electronMainOptions)).watch();
  await (await esbuild.context(preloadOptions)).watch();
  console.log("penguin: watching for changes...");
} else {
  const result = await esbuild.build(options);
  await emit(result);
  await Promise.all([
    esbuild.build(desktopOptions), esbuild.build(rendererOptions),
    esbuild.build(dictationOptions), esbuild.build(electronMainOptions), esbuild.build(preloadOptions),
  ]);
}
