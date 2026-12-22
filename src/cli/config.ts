import fs from "node:fs";
import fsPromises from "node:fs/promises";
import path from "node:path";
import { getConfigValue, loadConfig, readUserSettings, saveUserConfig, withUserConfigLock, setConfigValue, type PenguinConfig } from "../config/index.js";
import { boolFlag, jsonLine, line, type Ctx } from "./args.js";
import { readConfig } from "./runtime.js";

/* -------------------------------------------------------------------------- */
/* Init / sessions / config / MCP / checkpoints                                */
/* -------------------------------------------------------------------------- */

export async function initCommand(ctx: Ctx): Promise<number> {
  const settingsDir = path.join(ctx.workspace, ".penguin");
  const settingsFile = path.join(settingsDir, "settings.json");
  const memoryFile = path.join(ctx.workspace, "PENGUIN.md");
  const force = boolFlag(ctx.flags, "force");
  if (fs.existsSync(settingsFile) && !force) {
    throw new Error(`${settingsFile} already exists (use --force to replace it)`);
  }
  await fsPromises.mkdir(settingsDir, { recursive: true });
  const project: Partial<PenguinConfig> = {
    version: 1,
    ui: { theme: "auto" },
  };
  await fsPromises.writeFile(settingsFile, JSON.stringify(project, null, 2) + "\n", "utf8");
  let memoryCreated = false;
  if (!fs.existsSync(memoryFile) || force) {
    await fsPromises.writeFile(
      memoryFile,
      [
        "# PENGUIN.md",
        "",
        "Project instructions for Code Penguin. Keep this file concise.",
        "",
        "## Build and test",
        "",
        "- Add the exact build and test commands here.",
        "- Never claim a command passed unless it was actually run.",
        "",
      ].join("\n"),
      "utf8",
    );
    memoryCreated = true;
  }
  if (boolFlag(ctx.flags, "json")) {
    jsonLine(ctx.stdout, {
      initialized: true,
      settings: settingsFile,
      memory: memoryFile,
      memoryCreated,
    });
  } else {
    line(ctx.stdout, `initialized ${settingsFile}`);
    line(ctx.stdout, `${memoryCreated ? "created" : "kept existing"} memory ${memoryFile}`);
  }
  return 0;
}


function parseConfigValue(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

function assertSafeConfigPath(key: string): void {
  if (/(?:secret|token|password|passwd|api[_-]?key)(?!env)/i.test(key) && !/apiKeyEnv$/i.test(key)) {
    throw new Error(
      `refusing to persist secret-like key "${key}"; store only the environment variable name in model.apiKeyEnv`,
    );
  }
}

export async function configCommand(ctx: Ctx): Promise<number> {
  const sub = ctx.args.shift() ?? "show";
  const configFile = path.join(ctx.penguinHome, "penguin.json");
  const projectFile = path.join(ctx.workspace, ".penguin", "settings.json");
  if (sub === "path" || sub === "paths") {
    line(ctx.stdout, `user: ${configFile}`);
    line(ctx.stdout, `project: ${projectFile}`);
    return 0;
  }
  const config = await readConfig(ctx);
  if (sub === "show" || sub === "list") {
    if (boolFlag(ctx.flags, "json")) jsonLine(ctx.stdout, config);
    else {
      const walk = (value: unknown, prefix = ""): void => {
        if (value && typeof value === "object" && !Array.isArray(value)) {
          for (const [key, child] of Object.entries(value)) walk(child, prefix ? `${prefix}.${key}` : key);
        } else {
          line(ctx.stdout, `${prefix} = ${Array.isArray(value) ? JSON.stringify(value) : String(value)}`);
        }
      };
      walk(config);
    }
    return 0;
  }
  if (sub === "get") {
    const key = ctx.args.shift();
    if (!key) throw new Error("config get requires a key");
    const value = getConfigValue(config, key);
    if (value === undefined) throw new Error(`config key not found: ${key}`);
    if (boolFlag(ctx.flags, "json")) jsonLine(ctx.stdout, value);
    else line(ctx.stdout, typeof value === "string" ? value : JSON.stringify(value));
    return 0;
  }
  if (sub === "set") {
    const key = ctx.args.shift();
    const raw = ctx.args.join(" ").trim();
    if (!key || raw === "") throw new Error("config set requires <key> <value>");
    assertSafeConfigPath(key);
    const savedTo = await withUserConfigLock(ctx.penguinHome, async () => {
      const updated = setConfigValue(await readUserSettings(ctx.penguinHome), key, parseConfigValue(raw));
      // Re-run layered loading with the edited object as the final override to
      // reuse the same validation rules as normal startup.
      await loadConfig({
        workspace: ctx.workspace,
        penguinHome: ctx.penguinHome,
        overrides: updated,
        env: ctx.env,
      });
      return saveUserConfig(ctx.penguinHome, updated);
    });
    line(ctx.stdout, `${key} updated in ${savedTo}`);
    return 0;
  }
  throw new Error(`unknown config command: ${sub}`);
}
