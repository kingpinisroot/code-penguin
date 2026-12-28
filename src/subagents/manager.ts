// PENGUIN: isolated helper agents running the same verified agent loop.
// Subagents return structured results and never share mutable chat state.
import { runAgentLoop, type AgentLoopOptions } from "../core/loop.js";
import { KNOWN_CLASSES } from "../core/parallel-calls.js";
import { subagentPolicy, type SubagentDef } from "./index.js";
import { DEFAULT_PROJECT_CONTEXT } from "../runtime/settings.js";
import { transcriptEntries, type CollectedMessage, type SubagentTranscriptEntry } from "./transcript.js";

export interface SubagentResult {
  name: string;
  output: string;
  toolsUsed: string[];
  summary: string;
  success: boolean;
  turns: number;
  error?: string;
  /** Bounded, redacted conversation of the helper (task, replies, tool displays). */
  transcript: { entries: SubagentTranscriptEntry[]; truncated: boolean };
}

export type SubagentLoopOptions = Partial<Omit<AgentLoopOptions, "prompt">> & {
  workspace?: string;
};

export interface SubagentTask {
  def: SubagentDef;
  task: string;
}

export class SubagentManager {
  async spawn(
    def: SubagentDef,
    task: string,
    opts: SubagentLoopOptions = {},
  ): Promise<SubagentResult> {
    const workspace = opts.workspace ?? process.cwd();
    const system = [
      `You are a Penguin helper agent named "${def.name}".`,
      def.description,
      def.prompt,
      "You are isolated from the parent conversation. Execute only the work needed, then report a concise result with relevant file paths and verification.",
    ]
      .filter(Boolean)
      .join("\n");

    // Bounded delegation: a top-level helper marked canDelegate may spawn one
    // more level of helpers. Those children never delegate (no canDelegate,
    // no task tool), so recursion depth is at most two.
    const depth = Math.max(0, Math.floor(opts.subagentDepth ?? 0));
    const children = def.canDelegate === true && depth < 1
      ? (opts.subagents ?? []).filter((child) => child.name !== def.name).map(({ canDelegate: _canDelegate, ...child }) => ({
        ...child, ...(child.allowedTools ? { allowedTools: child.allowedTools.filter((tool) => tool !== "task") } : {}),
      }))
      : [];
    const delegation = children.length
      ? { subagentManager: this, subagents: children, subagentDepth: depth + 1 }
      : { subagentManager: undefined, subagents: undefined, subagentDepth: depth + 1 };
    const policy = subagentPolicy(def, opts.permissionMode ?? "default", opts.allowedTools);
    const allowedTools = children.length ? policy.allowedTools : policy.allowedTools?.filter((tool) => tool !== "task");
    // Goldfish isolation: no project instructions, user instructions, or rules.
    const isolation = def.omitClaudeMd === true ? {
      rules: false,
      loadUserInstructionFiles: false,
      projectContext: {
        ...(opts.projectContext ?? DEFAULT_PROJECT_CONTEXT),
        instructions: "",
        loadInstructionFiles: false,
      },
    } : {};
    // Collected as the loop reports them, so a helper that throws still has a transcript.
    const collected: CollectedMessage[] = [];
    const onMessage: SubagentLoopOptions["onMessage"] = async (message, response) => {
      collected.push({ message, ...(response?.reasoning ? { reasoning: response.reasoning } : {}) });
      return opts.onMessage?.(message, response);
    };
    const transcript = () => transcriptEntries(task, collected);
    try {
      const result = await runAgentLoop({
        ...opts,
        onMessage,
        workspace,
        model: def.model ?? opts.model,
        maxTurns: Math.min(def.maxTurns ?? Infinity, opts.maxTurns ?? 20),
        ...policy,
        allowedTools,
        ...isolation,
        prompt: task,
        hostTools: undefined,
        ...delegation,
        systemPrompt: [opts.systemPrompt, system].filter(Boolean).join("\n\n"),
      });
      const toolsUsed = [
        ...new Set(
          result.messages.flatMap((message) =>
            message.role === "assistant"
              ? (message.toolCalls ?? []).map((call) => call.name)
              : [],
          ),
        ),
      ];
      const output = result.finalContent;
      return {
        name: def.name,
        output,
        toolsUsed,
        summary: output.trim() || `Subagent "${def.name}" completed the task.`,
        success: result.stopReason !== "aborted",
        turns: result.turns,
        ...(result.stopReason === "aborted" ? { error: "Run stopped" } : {}),
        transcript: transcript(),
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        name: def.name,
        output: "",
        toolsUsed: [],
        summary: `Subagent "${def.name}" failed: ${message}`,
        success: false,
        turns: 0,
        error: message,
        transcript: transcript(),
      };
    }
  }

  async runParallel(
    tasks: SubagentTask[],
    opts: SubagentLoopOptions = {},
    concurrency = 3,
  ): Promise<SubagentResult[]> {
    const limit = Math.max(1, Math.min(concurrency, tasks.length || 1));
    const results: SubagentResult[] = new Array(tasks.length);
    let next = 0;

    async function worker(manager: SubagentManager): Promise<void> {
      for (;;) {
        const index = next++;
        if (index >= tasks.length) return;
        const item = tasks[index];
        results[index] = await manager.spawn(item.def, item.task, opts);
      }
    }

    await Promise.all(Array.from({ length: limit }, () => worker(this)));
    return results;
  }
}

// It starts helpers with exactly the policy and tools it is given, so read-only ones may overlap.
KNOWN_CLASSES.add(SubagentManager.prototype);

export const subagentRegistry = new Map<string, SubagentDef>();

export function registerSubagent(def: SubagentDef): void {
  subagentRegistry.set(def.name, def);
}

export function getSubagent(name: string): SubagentDef | undefined {
  return subagentRegistry.get(name);
}
