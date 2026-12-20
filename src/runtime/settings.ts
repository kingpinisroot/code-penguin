import { MAX_CONCURRENT_DELEGATES } from "./orchestrator-tools.js";

export interface AgentSettings {
  autonomy: number;
  alwaysPlan: boolean;
  planComplex: boolean;
  clarifyEarly: boolean;
  implementAfterConfirmation: boolean;
  confirmApproach: boolean;
  communication: "concise" | "detailed" | "adaptive";
  promptMode: "standard" | "customize" | "advanced";
  customInstructions: string;
  workflowInstructions: string;
  /** Delegated tasks one run may have in flight, 1 to MAX_CONCURRENT_DELEGATES. Further calls wait in order. */
  maxConcurrentDelegates: number;
}

export interface ProjectContext {
  instructions: string;
  loadInstructionFiles: boolean;
}

export const DEFAULT_AGENT: AgentSettings = {
  autonomy: 50, alwaysPlan: false, planComplex: true, clarifyEarly: true,
  implementAfterConfirmation: true, confirmApproach: true, communication: "adaptive",
  promptMode: "standard", customInstructions: "", workflowInstructions: "",
  maxConcurrentDelegates: MAX_CONCURRENT_DELEGATES,
};

export const DEFAULT_PROJECT_CONTEXT: ProjectContext = { instructions: "", loadInstructionFiles: true };

export const AUTONOMY_RANGES = [
  { max: 33, label: "Conservative", description: "Check in before significant steps and keep changes narrow." },
  { max: 66, label: "Balanced", description: "Handle routine decisions independently and check in on material choices." },
  { max: 100, label: "Autonomous", description: "Carry clear tasks through implementation and verification with fewer routine check-ins." },
] as const;

export function readRuntimeSettings(input: unknown, project: unknown) {
  function read<T extends object>(value: unknown, defaults: T, label: string): T {
    if (value === undefined) return { ...defaults };
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${label} must be an object.`);
    const result = { ...defaults };
    for (const [key, field] of Object.entries(value)) {
      if (!Object.hasOwn(defaults, key) || typeof field !== typeof defaults[key as keyof T] ||
          (typeof field === "string" && field.length > 12_000)) throw new Error(`Invalid ${label}.${key}.`);
      result[key as keyof T] = field as T[keyof T];
    }
    return result;
  }

  const agent = read(input, DEFAULT_AGENT, "agent");
  if (!Number.isInteger(agent.autonomy) || agent.autonomy < 0 || agent.autonomy > 100) {
    throw new Error("Agent autonomy must be an integer from 0 to 100.");
  }
  if (!Number.isInteger(agent.maxConcurrentDelegates) || agent.maxConcurrentDelegates < 1 ||
      agent.maxConcurrentDelegates > MAX_CONCURRENT_DELEGATES) {
    throw new Error(`Agent maxConcurrentDelegates must be an integer from 1 to ${MAX_CONCURRENT_DELEGATES}.`);
  }
  if (!["concise", "detailed", "adaptive"].includes(agent.communication) ||
      !["standard", "customize", "advanced"].includes(agent.promptMode)) {
    throw new Error("Unknown agent communication style or prompt mode.");
  }
  return { agent, project: read(project, DEFAULT_PROJECT_CONTEXT, "projectContext") };
}
