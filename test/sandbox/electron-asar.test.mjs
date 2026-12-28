import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { access, copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { bundleScanWorkerPlugin } from "../../scripts/bundle-scan-worker.js";
import { killableEnv } from "../fixtures/childProcess.mjs";

const require = createRequire(import.meta.url);

async function executable(target) {
  try { await access(target, constants.X_OK); return true; } catch { return false; }
}

function electronBinary() {
  try {
    const binary = require("electron");
    return typeof binary === "string" ? binary : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Electron patches node:fs so an .asar archive looks like a directory. The
 * sandbox must inspect the real filesystem (original-fs) or it fails with
 * EISDIR while walking a workspace that contains one. This runs a real
 * Electron main process because the ASAR wrapper only exists there.
 */
test("Electron ASAR entries stay regular files for sandbox inspection", async (t) => {
  if (process.platform !== "linux") return t.skip("Electron ASAR fixture is Linux-only.");
  const binary = electronBinary();
  if (!binary || !(await executable(binary))) return t.skip("Electron is not installed.");
  const xvfb = "/usr/bin/xvfb-run";
  const command = process.env.DISPLAY ? binary : await executable(xvfb) ? xvfb : undefined;
  if (!command) return t.skip("Electron needs a display or xvfb-run.");
  const asarSource = join(dirname(binary), "resources", "default_app.asar");
  try { await access(asarSource); } catch { return t.skip("Electron's default_app.asar is unavailable."); }

  const temp = await mkdtemp(join(tmpdir(), "penguin-electron-asar-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const workspace = join(temp, "workspace");
  await mkdir(workspace);
  const asar = join(workspace, "default_app.asar");
  await copyFile(asarSource, asar);
  const bundle = join(temp, "sandbox.mjs");
  await build({
    entryPoints: [fileURLToPath(new URL("../../src/sandbox/linux.ts", import.meta.url))],
    bundle: true, platform: "node", format: "esm", outfile: bundle, logLevel: "silent",
    plugins: [bundleScanWorkerPlugin],
  });
  const main = join(temp, "main.mjs");
  await writeFile(main, `
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { app } = require("electron");
const fs = require("node:fs");
const original = require("original-fs");
const { linuxSandboxArgs } = await import(${JSON.stringify(bundle)});
const asar = ${JSON.stringify(asar)};
const workspace = ${JSON.stringify(workspace)};
async function run() {
  const observed = { patched: fs.lstatSync(asar).isDirectory(), original: original.lstatSync(asar).isDirectory() };
  let sandbox;
  try {
    const args = await linuxSandboxArgs({ workspace, cwd: workspace, mode: "workspace-write", network: "blocked",
      denyRules: { workspaceRoot: workspace, basenames: new Set(), paths: [], statePaths: new Set(), pluginRoots: [] } });
    sandbox = { ok: true, args: args.length };
  } catch (error) {
    sandbox = { ok: false, code: error.code, message: error.message };
  }
  console.log("RESULT " + JSON.stringify({ ...observed, sandbox }));
  app.exit(0);
}
app.whenReady().then(run, (error) => { console.error(error); app.exit(1); });
`);

  const { ELECTRON_RUN_AS_NODE: _ignored, ...environment } = process.env;
  const argv = command === binary ? [binary, main] : [xvfb, "-a", binary, main];
  const child = spawn(argv[0], argv.slice(1), { env: killableEnv(environment), stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const timer = setTimeout(() => child.kill("SIGKILL"), 60_000);
  t.after(() => clearTimeout(timer));
  const code = await new Promise((resolve) => child.once("close", resolve));
  const line = stdout.split("\n").find((entry) => entry.startsWith("RESULT "));
  assert.ok(line, `Electron produced no result (exit ${code}): ${stderr.slice(-2000)}`);
  const result = JSON.parse(line.slice("RESULT ".length));
  assert.equal(result.patched, true, "Electron's ASAR-aware fs is active");
  assert.equal(result.original, false, "original-fs sees the archive as a file");
  assert.equal(result.sandbox.ok, true, result.sandbox.message);
  assert.ok(result.sandbox.args > 0);
});
