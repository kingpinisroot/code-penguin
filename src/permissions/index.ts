// PENGUIN: permission engine types (M3).
export type PermissionDecision = "allow" | "ask" | "deny";

export interface PermissionRule {
  tool: string;
  decision: PermissionDecision;
  pattern?: string;
}
