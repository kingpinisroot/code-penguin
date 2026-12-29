// esbuild plugin: puts the bundled sandbox scan worker into the bundle that starts it (see
// src/sandbox/workspace-scan-worker-source.ts). Every bundle that contains src/sandbox/linux.ts needs it.
import { build } from "esbuild";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const entry = fileURLToPath(new URL("../src/sandbox/workspace-scan-worker.ts", import.meta.url));

export const bundleScanWorkerPlugin = {
  name: "bundle-scan-worker",
  setup({ onLoad }) {
    onLoad({ filter: /[\\/]src[\\/]sandbox[\\/]workspace-scan-worker-source\.ts$/ }, async () => {
      const { outputFiles, metafile } = await build({
        entryPoints: [entry],
        platform: "node",
        target: "node20",
        // A worker started from text is a CommonJS script. It only requires built-in modules, from anywhere.
        format: "cjs",
        define: { "import.meta.url": '"file:///"' },
        bundle: true,
        minifySyntax: true,
        minifyWhitespace: true,
        write: false,
        metafile: true,
        logLevel: "warning",
      });
      return {
        contents: `export const scanWorkerSource = ${JSON.stringify(outputFiles[0].text)};\n`,
        loader: "js",
        watchFiles: Object.keys(metafile.inputs).map((file) => resolve(file)),
      };
    });
  },
};
