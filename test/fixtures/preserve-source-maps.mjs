// Keep the source maps of the built desktop bundles when the tests run through tsx.
// tsx rewrites dynamic imports and replaces the bundle's source map with an identity map, which hides
// src/desktop files from Node's coverage report. Import this after tsx; Node then reads the map
// written by build.js. Node versions without module.registerHooks keep the old behavior.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const moduleApi = await import("node:module");
if (typeof moduleApi.registerHooks === "function") {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const desktop = path.join(root, "dist", "desktop");
  moduleApi.registerHooks({
    load(url, context, nextLoad) {
      if (url.startsWith("file:")) {
        const file = fileURLToPath(url);
        if (file.startsWith(desktop + path.sep) && file.endsWith(".mjs")) {
          return { format: "module", source: readFileSync(file), shortCircuit: true };
        }
      }
      return nextLoad(url, context);
    },
  });
}
