// PENGUIN: plan mode data model and tool guard.
export type PlanPermissionMode = "plan" | "accept-edits" | "default";

export interface PlanFileChange {
  path: string;
  before?: string;
  after: string;
}

export interface PlanStep {
  id: string;
  description: string;
  tool?: string;
  args?: Record<string, unknown>;
  rationale: string;
}

export interface PlanResult {
  steps: PlanStep[];
  fileChanges: PlanFileChange[];
  rationale: string;
  approved: boolean;
}

export class PlanMode {
  private readonly readOnlyTools = new Set(["readFile", "glob", "grep", "listFiles", "memorySearch", "memoryRead", "conversationSearch", "sourceList", "sourceRead", "loadSkill"]);

  async propose(prompt: string, plannedSteps?: PlanStep[]): Promise<PlanResult> {
    const steps: PlanStep[] = [
      {
        id: "1",
        description: `Process: ${prompt}`,
        rationale: "AI analysis",
      },
      ...(plannedSteps ?? []),
    ];
    return {
      steps,
      fileChanges: [],
      rationale: "Proposed based on prompt analysis",
      approved: false,
    };
  }

  isAllowed(toolName: string, mode: PlanPermissionMode): boolean {
    if (mode === "accept-edits") return true;
    if (mode === "plan") return this.readOnlyTools.has(toolName);
    // default mode never auto-allows writes or shell; those require explicit permission.
    return this.readOnlyTools.has(toolName);
  }

  async approve(plan: PlanResult): Promise<PlanResult> {
    return { ...plan, approved: true };
  }
}

export const planMode = new PlanMode();
export async function createPlan(prompt: string): Promise<PlanResult> {
  return planMode.propose(prompt);
}
