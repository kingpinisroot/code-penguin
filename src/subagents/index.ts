export interface SubagentDef {
  name: string;
  description: string;
  prompt: string;
  model?: string;
  maxTurns?: number;
  permissionMode?: "default" | "accept-edits" | "plan" | "bypass";
  allowedTools?: string[];
  /** Display color from the agent definition. */
  color?: string;
  /** Run without project instruction files and rules (a fresh "goldfish" context). */
  omitClaudeMd?: boolean;
  /** May delegate once more to other helpers; the nested helper can never delegate. */
  canDelegate?: boolean;
  /** Plugin that supplied this helper. */
  pluginId?: string;
  /** Plugin-relative PNG or SVG icon. */
  iconPath?: string;
}

/**
 * Model-facing helpers are deliberately small and bounded. `explore` cannot
 * mutate, while `general` inherits the parent's approval callback and sandbox.
 */
export const DEFAULT_SUBAGENTS: SubagentDef[] = [
  {
    name: "explore",
    description: "Read-only codebase investigator for locating code and explaining behavior",
    prompt:
      "Inspect the workspace using readFile, glob, grep and listFiles only. " +
      "Return a concise map of the relevant files, symbols and behavior. Never modify files.",
    permissionMode: "plan",
    allowedTools: ["readFile", "glob", "grep", "listFiles"],
    maxTurns: 10,
  },
  {
    name: "general",
    description: "Focused implementation helper for a well-scoped subtask",
    prompt:
      "Complete only the delegated subtask. Inspect first, make minimal changes, and verify them. " +
      "Report files changed, commands run, and any remaining risk.",
    maxTurns: 12,
  },
];

const PERMISSION_ORDER = ["plan", "default", "accept-edits", "bypass"] as const;

export function subagentPolicy(def: SubagentDef, parentMode: NonNullable<SubagentDef["permissionMode"]>,
  parentTools?: string[]) {
  const requestedMode = def.permissionMode ?? parentMode;
  return {
    permissionMode: PERMISSION_ORDER[Math.min(PERMISSION_ORDER.indexOf(parentMode), PERMISSION_ORDER.indexOf(requestedMode))],
    allowedTools: def.allowedTools && parentTools
      ? def.allowedTools.filter((tool) => parentTools.includes(tool))
      : def.allowedTools ?? parentTools,
  };
}
