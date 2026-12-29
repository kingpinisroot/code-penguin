// Code Penguin: command-line interface.
//
// The CLI is intentionally thin: it loads layered configuration, constructs the
// security/runtime objects, and delegates the agent loop to src/core/loop.ts.
// All commands are usable without TTY; write approval is opt-in in headless mode.
import fs from "node:fs";

import { VERSION } from "./version.js";
import { isContextLimitError } from "./llm/errors.js";
import { DEFAULT_SUBAGENTS } from "./subagents/index.js";
import { removeLeftovers } from "./sandbox/stand-ins.js";
import { activateProject, importDesktopProjects, loadProjectRegistry, projectNameForWorkspace, updateProjectRegistry } from "./projects/index.js";
import { runApplicationHost } from "./application/host.js";
import {
  boolFlag,
  HELP_TEXT,
  jsonLine,
  line,
  messageOf,
  parseArgs,
  penguinHomeFromEnv,
  workspaceFromFlags,
  write,
  type CliInput,
  type CliOutput,
  type Ctx,
  type MainOptions,
  type ParsedArgs,
} from "./cli/args.js";
import { sessionCommand, sessionHistory } from "./cli/sessions.js";
import { runCommand } from "./cli/run.js";
import { checkpointCommand, runDoctor, tuiCommand } from "./cli/doctor.js";
import { configCommand, initCommand } from "./cli/config.js";
import { mcpCommand } from "./cli/mcp.js";

export { HELP_TEXT, parseArgs, penguinHomeFromEnv, sessionHistory, workspaceFromFlags, type MainOptions, type ParsedArgs };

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

  // What a killed Penguin left in projects; never holds up the command.
  if (!["", "help", "version"].includes(ctx.command)) void removeLeftovers().catch(() => undefined);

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
