import { TOOLS, type WorkbenchDestination } from "./workbench-layout.js";

export type CommandKey =
  | "terminal" | "sidebar" | "commit" | "find" | "newChat" | "search" | "quickOpen" | "detail" | "settings"
  | "shortcuts" | "send" | "alternate" | "after" | "newline" | "cycle" | "history" | "older" | "newer"
  | "dictate" | "stash" | "interrupt" | "escape";

/** The third entry is the ID of the button that runs the command, when it has one. */
export type KeyBinding = [keys: string, label: string, button?: string];

const keymap: Record<CommandKey, KeyBinding> = {
  terminal: ["Mod+j", "Toggle terminal", "tab-terminal"],
  sidebar: ["Mod+b", "Toggle main sidebar", "menu"],
  commit: ["Mod+Enter", "Commit staged changes"],
  find: ["Mod+f", "Find in chat"],
  newChat: ["Mod+n", "New chat", "new"],
  search: ["Mod+k", "Search chats", "command-open"],
  quickOpen: ["Mod+p", "Quick Open", "quick-open"],
  detail: ["Mod+Shift+l", "Cycle transcript detail", "transcript-detail"],
  settings: ["Mod+,", "Open settings"],
  shortcuts: ["?", "Keyboard shortcuts", "shortcuts-open"],
  send: ["Enter", "Send or use the selected run action"],
  alternate: ["Mod+Enter", "Switch between Queue and Steer for this message"],
  after: ["Alt+Enter", "Queue after run"],
  newline: ["Shift+Enter", "Insert a line break"],
  cycle: ["Shift+Tab", "Cycle chat permissions, or go to a waiting approval, in the composer"],
  history: ["Mod+r", "Search prompt history", "prompt-history"],
  older: ["ArrowUp", "Recall an earlier prompt on the first line"],
  newer: ["ArrowDown", "Recall a newer prompt on the last line"],
  dictate: ["Mod+Shift+d", "Dictate a message, or hold to talk"],
  stash: ["Mod+s", "Stash a draft or restore the latest stash"],
  interrupt: ["Escape", "Press twice to stop the run from the composer when enabled in Chat input"],
  escape: ["Escape", "Close the active menu, dialog or workbench", "workbench-close"],
};
const shortcut = (key: CommandKey): string => keymap[key][0].replace("Mod", /Mac/.test(navigator.platform) ? "⌘" : "Ctrl")
  .replace(/\+[a-z]$/, letter => letter.toUpperCase());
const ariaShortcut = (key: CommandKey): string => {
  const keys = keymap[key][0];
  return keys.includes("Mod") ? ["Control", "Meta"].map(mod => keys.replace("Mod", mod)).join(" ") : keys;
};
function matchesKey(event: KeyboardEvent, key: CommandKey): boolean {
  if (event.isComposing || event.getModifierState?.("AltGraph")) return false;
  const keys = keymap[key][0].split("+");
  return event.key.toLowerCase() === keys.at(-1)!.toLowerCase() &&
    (event.ctrlKey || event.metaKey) === keys.includes("Mod") && event.altKey === keys.includes("Alt") &&
    (event.key === "?" || event.shiftKey === keys.includes("Shift"));
}

export function releasesKey(event: Pick<KeyboardEvent, "key">, key: CommandKey): boolean {
  return keymap[key][0].toLowerCase().split("+").some(part =>
    part === "mod" ? ["Control", "Meta"].includes(event.key) : part === event.key.toLowerCase());
}

export { keymap, shortcut, ariaShortcut, matchesKey };

export type DestinationName = WorkbenchDestination;

export interface Destination {
  id: string;
  button: string;
  label: string;
  symbol: string;
  /** Workbench tabs that open in this destination. */
  leaves: string[];
}

const leavesOf = (destination: DestinationName): string[] =>
  Object.values(TOOLS).filter(tool => tool.destination === destination).flatMap(tool => tool.leaves);

export const destinations: Record<DestinationName, Destination> = {
  Git: { id: "toggle-stage", button: "workbench-toggle", label: "Toggle Git", symbol: "fork", leaves: leavesOf("Git") },
  Tools: { id: "toggle-tools", button: "activity-toggle", label: "Toggle tools", symbol: "workbench", leaves: leavesOf("Tools") },
};

export function destinationOf(leaf: string): DestinationName | undefined {
  return (Object.keys(destinations) as DestinationName[]).find(name => destinations[name].leaves.includes(leaf));
}

/** Names its button directly, or takes button and label from the keymap. */
interface LayoutEntry {
  id: string;
  symbol: string;
  key?: CommandKey;
  button?: string;
  label?: string;
}

export interface LayoutCommand {
  id: string;
  key: CommandKey | undefined;
  symbol: string;
  label: string;
  scope: "app";
  available(): boolean;
  run(): void;
}

// Bind actions once so the palette, restored recents and keyboard share availability.
export function layoutCommands($: (id: string) => HTMLElement & { disabled?: boolean }): LayoutCommand[] {
  const commands: LayoutEntry[] = [
    ...Object.values(destinations),
    { id: "new-worktree", button: "new-worktree", label: "New chat in worktree", symbol: "fork" },
    { id: "toggle-sidebar", key: "sidebar", symbol: "panel" },
    { id: "keys", key: "shortcuts", symbol: "right" },
    { id: "quick-open", key: "quickOpen", symbol: "file" },
  ];
  return commands.map(({ id, key, symbol, label, button }) => {
    const control = $(button ?? keymap[key!][2]!);
    return {
      id, key, symbol, label: label ?? keymap[key!][1], scope: "app",
      available: () => !control.disabled && (key !== "sidebar" || !$("workbench").ariaModal),
      run: () => control.click(),
    };
  });
}
