// PENGUIN: shared types for tools (breaks circular imports).

export interface ToolSpec {
  name: string;
  description: string;
  inputSchema: object;
}

export interface ToolContext {
  workspace: string;
  sandbox?: import("../sandbox/manager.js").SandboxManager;
  signal?: AbortSignal;
  sources?: Array<import("../sources.js").AgentSource>;
  memoryDirectory?: string;
  skills?: import("../runtime/prompt.js").RuntimeSkill[];
  /** Loaded instruction rules; loadRule only serves agent-requested ones. */
  rules?: import("../context/rules.js").InstructionRule[];
  readOnly?: boolean;
  env?: NodeJS.ProcessEnv;
  /**
   * Sandbox deny predicate. Receives an absolute path and returns true when
   * that path is protected (denyPaths/denyBasenames). Recursive tools use it
   * to omit denied files and directories from their results.
   */
  isPathDenied?: (absolutePath: string) => boolean;
}

export const TOOL_REGISTRY: Map<string, ToolSpec> = new Map();
