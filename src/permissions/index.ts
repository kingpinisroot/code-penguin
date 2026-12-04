// PENGUIN: permission decision model placeholder.
export type PermissionDecision = "allow" | "ask" | "deny";

export interface PermissionRule {
  tool: string;
  decision: PermissionDecision;
  pattern?: string;
}
