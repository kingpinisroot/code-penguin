export interface SubagentDef {
  name: string;
  description: string;
  prompt: string;
  model?: string;
  maxTurns?: number;
  permissionMode?: "default" | "accept-edits" | "plan" | "bypass";
  allowedTools?: string[];
}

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
