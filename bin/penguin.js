#!/usr/bin/env node

async function run() {
  try {
    const { main } = await import("../dist/penguin.mjs");
    const code = await main({ argv: process.argv.slice(2) });
    process.exitCode = code ?? 0;
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error
      ? String(error.code)
      : "";
    if (code === "ERR_MODULE_NOT_FOUND" || code === "ENOENT") {
      console.error("dist/penguin.mjs missing - run 'npm run build'");
      process.exitCode = 1;
    } else {
      console.error(error);
      process.exitCode = 1;
    }
  }
}

await run();
