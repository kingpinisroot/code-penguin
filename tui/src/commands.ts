export type CommandId =
  | "models" | "connect" | "provider" | "agents" | "agent"
  | "new" | "sessions" | "rename" | "delete" | "undo" | "redo" | "compact"
  | "mcp" | "permissions" | "status" | "usage" | "abort"
  | "help" | "settings" | "export" | "editor" | "exit" | "project";

export type CommandContext = {
  running?: boolean;
  hasProject?: boolean;
  hasSession?: boolean;
  hasMessages?: boolean;
  canUndo?: boolean;
  canRedo?: boolean;
  canEdit?: boolean;
  canAbort?: boolean;
};

type CommandDefinition = {
  id: CommandId;
  description: string;
  aliases?: readonly string[];
  argument?: string;
  available?: (context: CommandContext) => boolean;
};

export type MenuChoice = { id: string; label: string; description?: string; value: string };
export type CommandMatch =
  | { mode: "commands"; rows: MenuChoice[] }
  | { mode: "arguments"; command: CommandId; rows: MenuChoice[] };

const idle = (context: CommandContext) => !context.running;
const sessionIdle = (context: CommandContext) => !!context.hasSession && idle(context);

// These actions operate on the application. Prompt commands from skills and
// plugins belong to the agent's prompt flow and are not registered here.
const definitions: readonly CommandDefinition[] = [
  { id: "models", aliases: ["model"], description: "Browse or select a model", argument: "[provider] [model]", available: idle },
  { id: "connect", description: "Set up a provider and check its connection", argument: "[provider]", available: idle },
  { id: "provider", description: "Choose a provider", argument: "[provider]", available: idle },
  { id: "agents", description: "Browse agents", available: idle },
  { id: "agent", description: "Select an agent", argument: "[agent]", available: idle },
  { id: "new", aliases: ["clear"], description: "Start a new conversation", available: ({ hasProject }) => !!hasProject },
  { id: "sessions", aliases: ["resume"], description: "Switch sessions in this project", available: ({ hasProject }) => !!hasProject },
  { id: "project", aliases: ["projects"], description: "Switch projects", available: ({ hasProject }) => !!hasProject },
  { id: "rename", description: "Rename the current session", argument: "[title]", available: sessionIdle },
  { id: "delete", description: "Delete the current session", available: sessionIdle },
  { id: "undo", description: "Undo the latest conversation turn", available: (context) => sessionIdle(context) && !!context.canUndo },
  { id: "redo", description: "Restore the last undone turn", available: (context) => sessionIdle(context) && !!context.canRedo },
  { id: "compact", description: "Compact the conversation context", argument: "[off]", available: (context) => sessionIdle(context) && !!context.hasMessages },
  { id: "mcp", description: "Show or test MCP servers", argument: "[list | catalog | test [server]]", available: ({ hasProject }) => !!hasProject },
  { id: "permissions", description: "Inspect or change the approval mode", argument: "[mode]", available: idle },
  { id: "status", description: "Show provider, session, and runtime status" },
  { id: "usage", description: "Show token usage for this session", available: ({ hasSession }) => !!hasSession },
  { id: "abort", aliases: ["stop"], description: "Stop the active agent run", available: ({ canAbort, running }) => canAbort ?? !!running },
  { id: "help", aliases: ["?"], description: "Show commands and keyboard shortcuts" },
  { id: "settings", description: "Show application settings", available: idle },
  { id: "export", description: "Export this conversation as Markdown", argument: "[path]", available: ({ hasSession }) => !!hasSession },
  { id: "editor", aliases: ["edit"], description: "Edit a prompt in your terminal editor", available: (context) => context.canEdit !== false && idle(context) },
  { id: "exit", aliases: ["quit", "q"], description: "Exit Code Penguin" },
];

export function availableCommands(context: CommandContext): readonly CommandDefinition[] {
  return definitions.filter((command) => command.available?.(context) ?? true);
}

function commandRow(command: CommandDefinition): MenuChoice {
  const usage = [command.argument, ...(command.aliases ?? []).map((alias) => "/" + alias)].filter(Boolean).join(" · ");
  return {
    id: command.id,
    label: "/" + command.id,
    description: command.description + (usage ? " · " + usage : ""),
    value: "/" + command.id,
  };
}

export function commandRows(context: CommandContext): MenuChoice[] {
  return availableCommands(context).map(commandRow);
}

export function filterChoices(rows: readonly MenuChoice[], query: string): MenuChoice[] {
  const words = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
  return rows.filter(({ id, label, description = "", value }) => {
    const text = [id, label, description, value].join(" ").toLowerCase();
    return words.every((word) => text.includes(word));
  });
}

export function moveMenuCursor(index: number, direction: -1 | 1, length: number): number {
  return length ? (Math.min(index, length - 1) + direction + length) % length : 0;
}

function readInput(input: string): { name: string; args?: string } | undefined {
  const [, name, args] = /^\/([^\s]*)(?:[ \t]+([\s\S]*))?$/.exec(input) ?? [];
  return name === undefined ? undefined : { name: name.toLowerCase(), args };
}

function named(commands: readonly CommandDefinition[], name: string): CommandDefinition | undefined {
  return commands.find((command) => command.id === name || command.aliases?.includes(name));
}

export function getCommandMatch(input: string, context: CommandContext, argumentChoices?: (id: CommandId) => readonly MenuChoice[]): CommandMatch | undefined {
  const parsed = readInput(input);
  if (!parsed) return;
  const commands = availableCommands(context);
  const exact = named(definitions, parsed.name);
  if (exact && !commands.includes(exact)) return { mode: "commands", rows: [] };
  if (parsed.args !== undefined) {
    if (!exact || !argumentChoices) return;
    const rows = filterChoices(argumentChoices(exact.id), parsed.args);
    const query = parsed.args.trim().toLowerCase();
    const index = rows.findIndex(({ value }) => value.toLowerCase() === query);
    if (index > 0) rows.unshift(rows.splice(index, 1)[0]);
    if (rows.length) return { mode: "arguments", command: exact.id, rows };
    return;
  }
  const rows = filterChoices(commands.map(commandRow), parsed.name);
  if (exact) {
    const index = rows.findIndex(({ id }) => id === exact.id);
    if (index > 0) rows.unshift(rows.splice(index, 1)[0]);
  }
  return { mode: "commands", rows };
}

export function applyCommandChoice(match: CommandMatch, choice: MenuChoice): string {
  return match.mode === "commands" ? choice.value : "/" + match.command + " " + choice.value;
}

export function parseCommand(input: string, context: CommandContext): { id: CommandId; args: string } {
  const parsed = readInput(input.trim());
  if (!parsed?.name) throw new Error("Enter a slash command. Type /help to see commands.");
  const command = named(definitions, parsed.name);
  if (!command) throw new Error("Unknown command /" + parsed.name + ". Type /help to see commands.");
  if (command.available && !command.available(context)) {
    throw new Error("/" + command.id + " is unavailable in this context.");
  }
  const args = parsed.args?.trim() ?? "";
  if (args && !command.argument) throw new Error("/" + command.id + " does not accept arguments.");
  return { id: command.id, args };
}
