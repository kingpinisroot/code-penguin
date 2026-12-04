// PENGUIN: command-line interface entry point.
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

  if (KNOWN_COMMANDS.has(command)) {
    stdout.write(`${command}: not implemented yet\n`);
    return 0;
  }

  stderr.write(`unknown command: ${command}\n`);
  return 1;
}
