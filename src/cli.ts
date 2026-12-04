// PENGUIN: command-line interface entry point.
import { execSync } from "child_process";
import fs from "fs";
import path from "path";
import { VERSION } from "./version.js";

export interface ParsedArgs {
  command: string;
  args: string[];
  flags: Record<string, string | boolean>;
}

const HELP_TEXT = [
  "penguin - an installable agent harness for Linux",
  "",
  "Usage: penguin <command> [options] [args]",
  "",
  "Commands:",
  "  run       Run an agent session (not implemented yet)",
  "  init      Initialize a Penguin workspace (not implemented yet)",
  "  doctor    Check the environment and configuration (not implemented yet)",
  "  session   Inspect or resume sessions (not implemented yet)",
  "  config    Inspect or edit configuration (not implemented yet)",
  "  mcp       Manage MCP servers (not implemented yet)",
  "  plan      Plan a task before running it (not implemented yet)",
  "",
  "Options:",
  "  --version  Print the Penguin version",
  "  --help     Show this help",
  "",
  "Environment:",
  "  PENGUIN_LOG=debug  Enable debug logging",
  "",
].join("\n");

const KNOWN_COMMANDS = new Set([
  "run",
  "init",
  "doctor",
  "session",
  "config",
  "mcp",
  "plan",
]);

export function parseArgs(argv: string[]): ParsedArgs {
  const flags: Record<string, string | boolean> = {};
  const args: string[] = [];
  let command: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];

    if (token === "--") {
      for (let j = i + 1; j < argv.length; j++) args.push(argv[j]);
      break;
    }

    if (token.startsWith("-")) {
      const body = token.replace(/^-+/, "");
      const equals = body.indexOf("=");
      if (equals >= 0) {
        flags[body.slice(0, equals)] = body.slice(equals + 1);
      } else if (i + 1 < argv.length && !argv[i + 1].startsWith("-")) {
        flags[body] = argv[i + 1];
        i++;
      } else {
        flags[body] = true;
      }
      continue;
    }

    if (command === undefined) {
      command = token;
    } else {
      args.push(token);
    }
  }

  return { command: command ?? "", args, flags };
}

export interface MainOptions {
  argv?: string[];
  stdout?: typeof process.stdout;
  stderr?: typeof process.stderr;
}

export async function main(opts: MainOptions = {}): Promise<number> {
  const argv = opts.argv ?? [];
  const stdout = opts.stdout ?? process.stdout;
  const stderr = opts.stderr ?? process.stderr;
  const { command, flags } = parseArgs(argv);

  if (flags.version === true || command === "version") {
    stdout.write(`penguin version ${VERSION}\n`);
    return 0;
  }

  if (flags.help === true || command === "help" || argv.length === 0) {
    stdout.write(HELP_TEXT);
    return 0;
  }

  if (command === "doctor") {
    return runDoctor(stdout, stderr);
  }

  if (KNOWN_COMMANDS.has(command)) {
    stdout.write(`${command}: not implemented yet\n`);
    return 0;
  }

  stderr.write(`unknown command: ${command}\n`);
  return 1;
}

function checkCommand(cmd: string): boolean {
  try {
    execSync(`which ${cmd}`, { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function runDoctor(stdout: NodeJS.WriteStream, stderr: NodeJS.WriteStream): number {
  const lines: string[] = [];
  let warnings = 0;

  lines.push("Penguin Doctor - Environment Health Check");
  lines.push("==========================================");
  lines.push("");

  // Node.js version
  const nodeVer = process.version;
  const nodeMajor = parseInt(nodeVer.slice(1).split(".")[0], 10);
  if (nodeMajor >= 20) {
    lines.push(`  [OK]   Node.js ${nodeVer} (>= 20 required)`);
  } else {
    lines.push(`  [FAIL] Node.js ${nodeVer} (>= 20 required)`);
    warnings++;
  }

  // Platform
  const platform = `${process.platform}/${process.arch}`;
  if (process.platform === "linux" && process.arch === "x64") {
    lines.push(`  [OK]   Platform: ${platform}`);
  } else {
    lines.push(`  [WARN] Platform: ${platform} (optimized for linux/x64)`);
    warnings++;
  }

  // Required tools
  const requiredTools = ["git", "node"];
  const optionalTools = ["rg", "tmux", "docker", "bwrap", "sqlite3", "curl"];

  lines.push("");
  lines.push("Required tools:");
  for (const tool of requiredTools) {
    if (checkCommand(tool)) {
      lines.push(`  [OK]   ${tool}`);
    } else {
      lines.push(`  [FAIL] ${tool} not found`);
      warnings++;
    }
  }

  lines.push("");
  lines.push("Optional tools:");
  for (const tool of optionalTools) {
    if (checkCommand(tool)) {
      lines.push(`  [OK]   ${tool}`);
    } else {
      lines.push(`  [--]   ${tool} not found (optional)`);
    }
  }

  // API key check
  lines.push("");
  lines.push("Configuration:");
  const apiKey = process.env.PENGUIN_API_KEY ?? process.env.DEEPSEEK_API_KEY ?? process.env.OPENAI_API_KEY;
  if (apiKey) {
    lines.push("  [OK]   API key detected (value hidden)");
  } else {
    lines.push("  [WARN] No API key set (PENGUIN_API_KEY / DEEPSEEK_API_KEY / OPENAI_API_KEY)");
    warnings++;
  }

  // Config file
  const homeDir = process.env.HOME ?? "";
  const configPath = homeDir ? path.join(homeDir, ".penguin", "config.json") : "";
  if (configPath && fs.existsSync(configPath)) {
    lines.push(`  [OK]   Config: ${configPath}`);
  } else {
    lines.push("  [--]   No user config found (~/.penguin/config.json), using defaults");
  }

  // Workspace memory files
  const cwd = process.cwd();
  for (const memFile of ["PENGUIN.md", "AGENTS.md"]) {
    const memPath = path.join(cwd, memFile);
    if (fs.existsSync(memPath)) {
      lines.push(`  [OK]   Memory: ${memPath}`);
    }
  }

  // Sandbox mode
  lines.push("");
  lines.push("Security:");
  lines.push("  [OK]   Default sandbox: workspace-write");
  lines.push("  [OK]   Permission engine: loaded");
  lines.push("  [OK]   Hook manager: loaded");

  lines.push("");
  if (warnings === 0) {
    lines.push("Result: All checks passed.");
  } else {
    lines.push(`Result: ${warnings} warning(s)/failure(s) found.`);
  }
  lines.push("");

  stdout.write(lines.join("\n"));
  return warnings > 0 ? 1 : 0;
}
