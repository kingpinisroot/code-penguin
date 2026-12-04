export interface SubagentDef {
  name: string;
  description: string;
  prompt: string;
  model?: string;
  maxTurns?: number;
  permissionMode?: "default" | "accept-edits" | "plan" | "bypass";
  allowedTools?: string[];
}
