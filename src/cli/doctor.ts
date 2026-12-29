import fs, { constants as fsConstants } from "node:fs";
import fsPromises from "node:fs/promises";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import type { PenguinConfig } from "../config/index.js";
import { createCheckpointStore } from "../checkpoints/index.js";
import { requireHostGit } from "../sandbox/host-git.js";
import { boolFlag, jsonLine, line, messageOf, stringFlag, type Ctx } from "./args.js";
import { askLine, buildSecurity, readConfig } from "./runtime.js";

/* -------------------------------------------------------------------------- */
/* Doctor                                                                      */
/* -------------------------------------------------------------------------- */

interface DoctorCheck {
  name: string;
  status: "ok" | "warn" | "fail";
  detail: string;
}

function commandExists(command: string, envPath = process.env.PATH ?? ""): boolean {
  for (const dir of envPath.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, command);
    try {
      fs.accessSync(candidate, fsConstants.X_OK);
      return true;
    } catch {
      // keep looking
    }
  }
  return false;
}

export async function tuiCommand(ctx: Ctx): Promise<number> {
  if (!ctx.stdin.isTTY || !ctx.stdout.isTTY) throw new Error("The TUI requires an interactive terminal.");
  const bunVersion = spawnSync("bun", ["--version"], { env: ctx.env, encoding: "utf8" });
  const [major, minor, patch] = (bunVersion.stdout ?? "").trim().split(".").map(Number);
  if (bunVersion.status !== 0 || !(major > 1 || major === 1 && (minor > 4 || minor === 4 && patch >= 5))) {
    throw new Error("Install Bun 1.4.5 or newer to use penguin tui.");
  }
  const invoked = process.argv[1] ? fs.realpathSync(path.resolve(process.argv[1])) : path.resolve("bin/penguin.js");
  const parent = path.resolve(path.dirname(invoked), "..");
  const installedTui = path.join(ctx.penguinHome, "tui");
  const tuiRoot = ctx.env.PENGUIN_TUI_ROOT ??
    (fs.existsSync(path.join(installedTui, "src", "main.tsx")) ? installedTui : path.join(parent, "tui"));
  const entry = path.join(tuiRoot, "src", "main.tsx");
  const backend = ctx.env.PENGUIN_BACKEND_ENTRY ?? path.join(parent, "bin", "penguin.js");
  if (!fs.existsSync(entry) || !fs.existsSync(backend)) throw new Error("TUI files are missing; install the Code Penguin TUI add-on and rebuild the CLI.");
  const child = spawn("bun", ["run", entry], {
    cwd: ctx.workspace,
    env: { ...ctx.env, PENGUIN_HOME: ctx.penguinHome, PENGUIN_BACKEND_ENTRY: backend },
    stdio: "inherit",
  });
  const forwardInterrupt = () => child.kill("SIGINT");
  const forwardTerminate = () => child.kill("SIGTERM");
  const cleanup = () => {
    process.off("SIGINT", forwardInterrupt);
    process.off("SIGTERM", forwardTerminate);
    process.off("exit", forwardTerminate);
  };
  process.on("SIGINT", forwardInterrupt);
  process.on("SIGTERM", forwardTerminate);
  process.on("exit", forwardTerminate);
  return new Promise((resolve, reject) => {
    child.once("error", (error) => { cleanup(); reject(error); });
    child.once("close", (code, signal) => { cleanup(); resolve(signal ? 130 : code ?? 1); });
  });
}

export async function runDoctor(ctx: Ctx): Promise<number> {
  const checks: DoctorCheck[] = [];
  const nodeMajor = Number(process.version.slice(1).split(".")[0]);
  checks.push({
    name: "Node.js",
    status: nodeMajor >= 20 ? "ok" : "fail",
    detail: `${process.version} (>=20 required)`,
  });
  checks.push({
    name: "Platform",
    status: process.platform === "linux" && process.arch === "x64" ? "ok" : "fail",
    detail: `${process.platform}/${process.arch} (linux/x64 supported)`,
  });
  for (const tool of ["node", "npm"]) {
    checks.push({
      name: `tool:${tool}`,
      status: commandExists(tool, ctx.env.PATH ?? "") ? "ok" : "warn",
      detail: commandExists(tool, ctx.env.PATH ?? "") ? "found" : "not found on PATH",
    });
  }
  for (const tool of ["rg", "tmux", "curl"]) {
    checks.push({
      name: `optional:${tool}`,
      status: commandExists(tool, ctx.env.PATH ?? "") ? "ok" : "warn",
      detail: commandExists(tool, ctx.env.PATH ?? "") ? "found" : "not found (optional)",
    });
  }

  let config: PenguinConfig | undefined;
  try {
    config = await readConfig(ctx);
    checks.push({ name: "config", status: "ok", detail: "valid layered configuration" });
  } catch (error) {
    checks.push({ name: "config", status: "fail", detail: messageOf(error) });
  }
  if (config) {
    const keyNames = [
      config.model?.apiKeyEnv,
      "PENGUIN_API_KEY",
      "DEEPSEEK_API_KEY",
      "OPENAI_API_KEY",
      "ANTHROPIC_API_KEY",
    ].filter((name): name is string => Boolean(name));
    const configured = [...new Set(keyNames)].some((name) => Boolean(ctx.env[name]));
    checks.push({
      name: "api-key",
      status: configured || config.model?.provider === "ollama" ? "ok" : "warn",
      detail: configured
        ? "credential environment variable is set (value hidden)"
        : "no credential env var set; local endpoints can run without one",
    });
    const { sandbox } = await buildSecurity(ctx, config);
    try {
      const { version, executable } = requireHostGit(ctx.env.PATH);
      checks.push({ name: "tool:git", status: "ok", detail: `Git ${version} (${executable}) enforces safe.bareRepository=explicit` });
    } catch (error) {
      checks.push({ name: "tool:git", status: sandbox.getMode() === "off" ? "warn" : "fail", detail: messageOf(error) });
    }
    const diagnostic = await sandbox.diagnose();
    checks.push({
      name: "sandbox",
      status: diagnostic.status === "available" ? "ok" : diagnostic.status === "off" ? "warn" : "fail",
      detail: diagnostic.status === "available" ? `Bubblewrap probe passed in ${diagnostic.mode}; shell network ${diagnostic.network}` :
        diagnostic.detail || "Bubblewrap could not start.",
    });
  }
  try {
    fs.accessSync(ctx.workspace, fsConstants.W_OK);
    checks.push({ name: "workspace", status: "ok", detail: `${ctx.workspace} is writable` });
  } catch {
    checks.push({ name: "workspace", status: "warn", detail: `${ctx.workspace} is not writable` });
  }

  if (boolFlag(ctx.flags, "json")) {
    jsonLine(ctx.stdout, { ok: !checks.some((c) => c.status === "fail"), checks });
  } else {
    line(ctx.stdout, "Code Penguin Doctor");
    line(ctx.stdout, "===================");
    for (const check of checks) {
      const marker = check.status === "ok" ? "[OK]" : check.status === "warn" ? "[WARN]" : "[FAIL]";
      line(ctx.stdout, `${marker.padEnd(7)} ${check.name}: ${check.detail}`);
    }
    line(ctx.stdout);
    line(ctx.stdout, checks.some((c) => c.status === "fail") ? "Result: failures found" : "Result: environment is usable");
  }
  return checks.some((c) => c.status === "fail") ? 1 : 0;
}

export async function checkpointCommand(ctx: Ctx): Promise<number> {
  const sub = ctx.args.shift() ?? "list";
  const config = sub === "list" || sub === "ls" ? undefined : await readConfig(ctx);
  const store = await createCheckpointStore({
    workspace: ctx.workspace,
    penguinHome: ctx.penguinHome,
    denyPaths: config?.sandbox?.denyPaths,
  });
  if (sub === "list" || sub === "ls") {
    const workspace = await fsPromises.realpath(ctx.workspace);
    const checkpoints = (await store.list()).filter(
      (item) => boolFlag(ctx.flags, "all") || item.workspace === workspace || item.workspace === ctx.workspace,
    );
    if (boolFlag(ctx.flags, "json")) jsonLine(ctx.stdout, checkpoints);
    else if (checkpoints.length === 0) line(ctx.stdout, "no checkpoints for this workspace");
    else for (const item of checkpoints) line(ctx.stdout, `${item.id}  ${item.createdAt}  ${item.fileCount} files${item.truncated !== false ? " (restore only)" : ""}  ${item.label}`);
    return 0;
  }
  if (sub === "create") {
    const label = stringFlag(ctx.flags, "label") ?? `manual ${new Date().toISOString()}`;
    const meta = await store.capture(label);
    if (boolFlag(ctx.flags, "json")) jsonLine(ctx.stdout, meta);
    else line(ctx.stdout, `${meta.id} created (${meta.fileCount} files, ${meta.totalBytes} bytes)${meta.truncated ? " (partial, restore only)" : ""}`);
    return 0;
  }
  if (sub === "rewind" || sub === "restore") {
    const id = ctx.args.shift();
    if (!id) throw new Error("checkpoint rewind requires a checkpoint id");
    if (!boolFlag(ctx.flags, "yes")) {
      if (!ctx.stdin.isTTY) throw new Error("checkpoint rewind requires --yes in non-interactive mode");
      const answer = await askLine(ctx, `Restore ${id}? type the checkpoint id: `);
      if (answer.trim() !== id) throw new Error("checkpoint rewind cancelled");
    }
    await store.rewind(id, id);
    line(ctx.stdout, `restored ${id}`);
    return 0;
  }
  throw new Error(`unknown checkpoint command: ${sub}`);
}

