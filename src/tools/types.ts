// PENGUIN: shared types for tools (breaks circular imports).

export interface ToolSpec {
  name: string;
  description: string;
  inputSchema: object;
  /**
   * "always": every call asks the user, whatever the approval mode (Full Access included) or allow rules,
   * and the answer is never remembered. Deny rules still deny. For consequential actions such as a push.
   */
  approval?: "always";
}

/** The project whose saved conversations conversationSearch may read. */
export interface ConversationScope {
  penguinHome: string;
  /** Omit outside the desktop: the project is then the one of the run's workspace. */
  projectId?: string;
  /** The conversation this run belongs to; it is never searched. */
  sessionId?: string;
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
  /** Set by the host, never by the model. Without it conversationSearch is unavailable. */
  conversations?: ConversationScope;
  readOnly?: boolean;
  env?: NodeJS.ProcessEnv;
  /**
   * Sandbox deny predicate. Receives an absolute path and returns true when
   * that path is protected (denyPaths/denyBasenames). Recursive tools use it
   * to omit denied files and directories from their results.
   */
  isPathDenied?: (absolutePath: string) => boolean;
  /**
   * Set by the desktop host when the user entered secrets for this chat (request_secret):
   * the environment for one bash command that names them. Unknown names throw.
   */
  secretEnvironment?: (names: readonly string[]) => Record<string, string>;
}

export const TOOL_REGISTRY: Map<string, ToolSpec> = new Map();
