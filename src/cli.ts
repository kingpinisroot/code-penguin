import { hookId } from "./runtime/capabilities.js";
import { runtimeLink } from "./sessions/index.js";
import { SubagentTranscriptStore, type SubagentTranscript } from "./subagents/transcript.js";
// Code Penguin: command-line interface.
//
// The CLI is intentionally thin: it loads layered configuration, constructs the
// security/runtime objects, and delegates the agent loop to src/core/loop.ts.
// All commands are usable without TTY; write approval is opt-in in headless mode.
import fs from "node:fs";
import fsPromises from "node:fs/promises";
import path from "node:path";
import { discoverCodexSkills } from "./skills/codex.js";
import { readSkillActivation } from "./skills/activation.js";
import { spawn, spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { constants as fsConstants } from "node:fs";
import { createInterface } from "node:readline/promises";

import { VERSION } from "./version.js";
import {
  DEFAULT_CONFIG,
  getConfigValue,
  loadConfig,
  readUserSettings,
  readProjectSettings,
  saveUserConfig,
  withUserConfigLock,
  setConfigValue,
  untrustedProjectSettings,
  type PenguinConfig,
  type SandboxMode,
  type SkillConfig,
} from "./config/index.js";
import { runAgentLoop, runStandaloneTool, type CompactionInfo, type LoopResult, type PriorCompaction, type ResponseMetadata } from "./core/loop.js";
import { compactedMessages, compactionBoundary, COMPACTION_SUMMARY_LIMIT, type CompactionBoundary } from "./sessions/threads.js";
import { resolveTelemetry, telemetryRequested } from "./telemetry/otel.js";
import { DEFAULT_REPO_MAP_TOKENS, MAX_REPO_MAP_TOKENS } from "./context/repomap.js";
import {
  configuredTarget,
  createProviderRoute,
  type LlmProvider,
  type ProviderSpec,
} from "./llm/registry.js";
import { isValidMaxTokens, MAX_OUTPUT_TOKENS_LIMIT, type ChatMessage, type ProviderStatus, type ProviderToolCall } from "./llm/provider.js";
import { isContextLimitError } from "./llm/errors.js";
import type { ReasoningMode } from "./llm/reasoning.js";
import type { ProviderTarget } from "./llm/routing.js";
import { PermissionEngine } from "./permissions/engine.js";
import type { PermissionRule } from "./permissions/index.js";
import { readRuntimeSettings } from "./runtime/settings.js";
import { createRuntimeSandbox, type SandboxManager } from "./sandbox/manager.js";
import { HookManager } from "./hooks/manager.js";
import { HOOK_EVENTS, type HookDef, type HookEvent } from "./hooks/index.js";
import { MemoryFileManager } from "./memory/filesystem.js";
import {
  appendResponseVariant,
  appendSessionEvent,
  chatSettings,
  runtimeMessages,
  createSession,
  deleteSession,
  exportSessionMarkdown,
  listSessions,
  loadSession,
  messagesFromEvents,
  redactSecretsInString,
  type Session,
  type SessionEvent,
} from "./sessions/index.js";
import {
  createCheckpointStore,
  type CheckpointMeta,
} from "./checkpoints/index.js";
import { McpManager, type McpResource } from "./mcp/client.js";
import type { McpServerDef } from "./mcp/index.js";
import { NullUI, type Ui } from "./ui/index.js";
import { TTYUI } from "./ui/tty.js";
import { sanitizeTerminalText } from "./ui/terminalText.js";
import type { ToolApprover, PermissionMode } from "./core/loop.js";
import { SubagentManager } from "./subagents/manager.js";
import { DEFAULT_SUBAGENTS } from "./subagents/index.js";
import { TOOL_REGISTRY } from "./tools/index.js";
import type { AgentSource, SourceReference } from "./sources.js";
import { activePluginComponents, PluginRegistry } from "./plugins/index.js";
import { expandSkillArguments } from "./plugins/markdown.js";
import { activateProject, importDesktopProjects, loadProjectRegistry, projectNameForWorkspace, updateProjectRegistry } from "./projects/index.js";
import { runApplicationHost } from "./application/host.js";
import { CHANGE_LIMITS, withoutPatches, type ChangeArtifact } from "./core/changes.js";

import {
  boolFlag,
  expandHome,
  HELP_TEXT,
  jsonLine,
  line,
  maxTokensFlag,
  messageOf,
  parseArgs,
  parseIntegerFlag,
  penguinHomeFromEnv,
  stringFlag,
  workspaceFromFlags,
  write,
  type CliInput,
  type CliOutput,
  type Ctx,
  type MainOptions,
  type ParsedArgs,
} from "./cli/args.js";

export { HELP_TEXT, parseArgs, penguinHomeFromEnv, workspaceFromFlags, type MainOptions, type ParsedArgs };

import {
  askLine,
  buildSecurity,
  connectConfiguredMcp,
  makeApprover,
  makeUi,
  mcpDefs,
  prepareProvider,
  readConfig,
  runtimePlugins,
  trustsProject,
} from "./cli/runtime.js";

import {
  boundedChanges,
  resolveSession,
  sessionCommand,
  sessionEventFor,
  sessionHistory,
} from "./cli/sessions.js";

export { sessionHistory };

import { runCommand } from "./cli/run.js";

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

async function tuiCommand(ctx: Ctx): Promise<number> {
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

async function runDoctor(ctx: Ctx): Promise<number> {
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
  for (const tool of ["node", "npm", "git"]) {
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

/* -------------------------------------------------------------------------- */
/* Init / sessions / config / MCP / checkpoints                                */
/* -------------------------------------------------------------------------- */

async function initCommand(ctx: Ctx): Promise<number> {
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

async function configCommand(ctx: Ctx): Promise<number> {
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

async function mcpCommand(ctx: Ctx): Promise<number> {
  const config = await readConfig(ctx);
  const defs = mcpDefs(config);
  const sub = ctx.args.shift() ?? "list";
  if (sub === "list" || sub === "ls") {
    const rows = Object.entries(defs).map(([name, def]) => ({
      name,
      transport: def.transport,
      target: def.transport === "stdio" ? [def.command, ...(def.args ?? [])].filter(Boolean).join(" ") : def.url,
      disabled: Boolean(def.disabled),
    }));
    if (boolFlag(ctx.flags, "json")) jsonLine(ctx.stdout, rows);
    else if (rows.length === 0) line(ctx.stdout, "no MCP servers configured");
    else for (const row of rows) line(ctx.stdout, `${row.disabled ? "off" : "on "} ${row.name} (${row.transport}) ${row.target ?? ""}`);
    return 0;
  }
  if (Object.keys(defs).length === 0) throw new Error("no MCP servers configured");

  const plugins = await runtimePlugins(ctx);
  const security = await buildSecurity(ctx, config, undefined, plugins.hooks, plugins.pluginRoots);
  if (!security.sandbox.permitsExternalMcp()) throw new Error("MCP is disabled by the sandbox policy.");
  const manager = new McpManager();
  const controller = new AbortController();
  const interrupt = () => controller.abort();
  process.on("SIGINT", interrupt);
  try {
    const result = await manager.connectAll(defs, {
      env: security.sandbox.sanitizeEnv(ctx.env as NodeJS.ProcessEnv), sandbox: security.sandbox, signal: controller.signal,
    });
    for (const failure of result.errors) line(ctx.stderr, `MCP unavailable: ${failure.server}: ${failure.error}`);
    if (result.connected.length === 0) throw new Error("no MCP servers connected");
    if (sub === "tools") {
      const tools = await manager.tools();
      if (boolFlag(ctx.flags, "json")) jsonLine(ctx.stdout, tools);
      else for (const tool of tools) line(ctx.stdout, `${tool.name}\t${tool.description}`);
      return 0;
    }
    if (sub === "test") {
      const name = ctx.args.shift();
      if (name && !manager.list().includes(name)) throw new Error(`MCP server not connected: ${name}`);
      line(ctx.stdout, `connected: ${manager.list().join(", ")}`);
      for (const tool of await manager.tools()) line(ctx.stdout, `  tool ${tool.name}`);
      return 0;
    }
    if (sub === "call") {
      const tool = ctx.args.shift();
      const rawArgs = ctx.args.join(" ") || "{}";
      if (!tool) throw new Error("mcp call requires a qualified tool name");
      let args: Record<string, unknown>;
      try {
        const parsed = JSON.parse(rawArgs);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("object required");
        args = parsed as Record<string, unknown>;
      } catch {
        throw new Error("mcp call arguments must be a JSON object");
      }
      const call = await runStandaloneTool({ id: "mcp-cli", name: tool, args }, {
        workspace: ctx.workspace, prompt: tool, permissionMode: security.mode, permissionEngine: security.permissions,
        sandboxManager: security.sandbox, hookManager: security.hooks, mcpManager: manager, memoryManager: security.memory,
        approveTool: makeApprover(ctx, security), signal: controller.signal,
      });
      if (call.error) throw new Error(call.error);
      const resultValue = JSON.parse(call.content);
      if (boolFlag(ctx.flags, "json")) jsonLine(ctx.stdout, resultValue);
      else for (const block of resultValue.content) {
        line(ctx.stdout, block.type === "text" ? block.text : JSON.stringify(block));
      }
      return resultValue.isError ? 1 : 0;
    }
    throw new Error(`unknown mcp command: ${sub}`);
  } finally {
    process.off("SIGINT", interrupt);
    await manager.closeAll();
  }
}

async function checkpointCommand(ctx: Ctx): Promise<number> {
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

/* -------------------------------------------------------------------------- */
/* Main                                                                        */
/* -------------------------------------------------------------------------- */

async function dispatch(ctx: Ctx): Promise<number> {
  switch (ctx.command) {
    case "":
    case "help":
      write(ctx.stdout, HELP_TEXT);
      return 0;
    case "version":
      line(ctx.stdout, `penguin version ${VERSION}`);
      return 0;
    case "run":
    case "chat":
      return runCommand(ctx);
    case "plan":
      return runCommand(ctx, { planOnly: true });
    case "resume": {
      const id = ctx.args.shift();
      if (!id) throw new Error("resume requires a session id (or use run --continue)");
      ctx.flags.resume = id;
      return runCommand(ctx);
    }
    case "doctor":
      return runDoctor(ctx);
    case "init":
      return initCommand(ctx);
    case "session":
      return sessionCommand(ctx, runCommand);
    case "config":
      return configCommand(ctx);
    case "mcp":
      return mcpCommand(ctx);
    case "checkpoint":
      return checkpointCommand(ctx);
    case "tui-backend":
      return runApplicationHost({
        stdin: ctx.stdin, stdout: ctx.stdout, stderr: ctx.stderr,
        cwd: ctx.workspace, env: ctx.env as NodeJS.ProcessEnv, penguinHome: ctx.penguinHome,
      }, main);
    case "tui":
      return tuiCommand(ctx);
    default:
      throw new Error(`unknown command: ${ctx.command}`);
  }
}

export async function main(opts: MainOptions = {}): Promise<number> {
  const argv = opts.argv ?? [];
  const stdin = opts.stdin ?? (process.stdin as CliInput);
  const stdout = opts.stdout ?? (process.stdout as CliOutput);
  const stderr = opts.stderr ?? (process.stderr as CliOutput);

  let parsed: ParsedArgs;
  try {
    parsed = parseArgs(argv);
  } catch (error) {
    line(stderr, `penguin: ${messageOf(error)}`);
    return 1;
  }

  if (parsed.flags.version === true) {
    line(stdout, `penguin version ${VERSION}`);
    return 0;
  }
  if (parsed.flags.help === true && parsed.command && parsed.command !== "help") {
    write(stdout, HELP_TEXT);
    return 0;
  }

  let workspace: string;
  try {
    workspace = workspaceFromFlags(parsed.flags, opts.cwd ?? process.cwd(), opts.env ?? process.env);
    const stat = fs.statSync(workspace);
    if (!stat.isDirectory()) throw new Error("not a directory");
  } catch (error) {
    line(stderr, `penguin: workspace is not a directory: ${workspaceFromFlags(parsed.flags)} (${messageOf(error)})`);
    return 1;
  }

  const ctx: Ctx = {
    argv,
    command: parsed.command,
    args: parsed.args,
    flags: parsed.flags,
    stdin,
    stdout,
    stderr,
    workspace,
    penguinHome: opts.penguinHome ?? penguinHomeFromEnv(opts.env ?? process.env),
    env: opts.env ?? process.env,
    desktop: opts.desktop,
  };

  try {
    return await dispatch(ctx);
  } catch (error) {
    if (boolFlag(parsed.flags, "json")) {
      jsonLine(stderr, { type: "error", error: messageOf(error), ...(isContextLimitError(error) ? { code: "context_limit" } : {}) });
    } else {
      line(stderr, `penguin: ${messageOf(error)}`);
    }
    if (ctx.env.PENGUIN_LOG === "debug" && error instanceof Error && error.stack) {
      line(stderr, error.stack);
    }
    return 1;
  }
}

export { activateProject, DEFAULT_SUBAGENTS, importDesktopProjects, loadProjectRegistry, projectNameForWorkspace, updateProjectRegistry };
