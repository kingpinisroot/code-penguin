#!/usr/bin/env node

import { spawn, spawnSync } from "node:child_process";
import { parseArgs } from "../dist/penguin.mjs";
import { startDesktop } from "../dist/desktop/server.mjs";

const { flags, args } = parseArgs(["desktop", ...process.argv.slice(2)]);
const supported = new Set(["cwd", "profile", "trust-project", "no-open", "help"]);
if (flags.help) {
  console.log("Usage: penguin-desktop [-C directory] [--profile name] [--trust-project] [--no-open]");
} else if (args.length || Object.keys(flags).some((name) => !supported.has(name)) ||
           flags.cwd === true || flags.profile === true) {
  console.error("Invalid desktop options. Run penguin-desktop --help.");
  process.exitCode = 1;
} else {
  try {
    const { url } = await startDesktop({
      cwd: flags.cwd,
      profile: flags.profile,
      trustProject: flags["trust-project"] === true,
    });
    console.log(`Code Penguin is running at ${url}`);
    console.log("Press Ctrl+C to stop the desktop server.");
    if (!flags["no-open"]) {
      const browser = ["chromium", "chromium-browser", "google-chrome", "brave-browser"]
        .find((name) => spawnSync("which", [name], { stdio: "ignore" }).status === 0);
      const child = spawn(browser ?? "xdg-open", browser ? [`--app=${url}`] : [url], { stdio: "ignore" });
      child.on("error", () => console.error("Open the address above in your browser."));
      child.on("exit", (code) => {
        if (code) console.error("Open the address above in your browser.");
      });
      child.unref();
    }
  } catch (error) {
    console.error(`penguin-desktop: ${error.message}`);
    process.exitCode = 1;
  }
}
