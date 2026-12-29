// PENGUIN: Which calls of one model response may run side by side.
//
// Calls run one after another unless overlapping them cannot change what they do. That is decided from what a call is able to do
// under the policy it will run with, never from its name or prompt alone. Whatever cannot be established here runs alone.
import { HookManager } from "../hooks/manager.js";
import type { ProviderToolCall } from "../llm/provider.js";
import { PermissionEngine } from "../permissions/engine.js";
import { MAX_CONCURRENT_DELEGATES } from "../runtime/orchestrator-tools.js";
import { subagentPolicy } from "../subagents/index.js";
import { TOOL_REGISTRY } from "../tools/index.js";
import type { LoopContext } from "./loop-context.js";
import { READ_ONLY_TOOLS } from "./tool-runner.js";

/** The classes whose behavior is known here. SubagentManager adds itself: it runs the loop, so this module cannot import it. */
export const KNOWN_CLASSES = new WeakSet<object>([HookManager.prototype, PermissionEngine.prototype]);

/**
 * Whether the object is exactly one of these classes, with all of its methods. A subclass, a wrapper or an object with a replaced
 * method may start other helpers or ask other questions than the checks below expect, and it has no way to vouch for itself.
 */
function isKnown(value: object | undefined): boolean {
  const known: Record<string, unknown> | null = value ? Object.getPrototypeOf(value) : null;
  return known !== null && KNOWN_CLASSES.has(known) &&
    Object.getOwnPropertyNames(known).every((name) => (value as Record<string, unknown>)[name] === known[name]);
}

/** Up to `limit` adjacent calls of one tool may overlap, as long as each of them `allows` it. */
export interface CallOverlap {
  limit: number;
  allows(call: ProviderToolCall): boolean;
}

/** How calls of this tool may overlap; undefined when they always run alone. */
export function callOverlap(tool: string, context: LoopContext): CallOverlap | undefined {
  const { opts, permissionMode, permissions, hooks, provider } = context;
  const source = context.tools.find((item) => item.spec.name === tool)?.source;
  const host = opts.hostTools?.parallel;
  if (source === "host" && host?.tool === tool) {
    return { limit: host.limit, allows: ({ args }) => permissionMode === "bypass" || permissions.checkTool(tool, args, true) !== "ask" };
  }
  // Helpers use the lead's provider. A server with one slot would let all but one of them time out, or send them to a fallback.
  if (source !== "subagent" || !provider.concurrentRequests || ![opts.subagentManager, hooks, permissions].every(isKnown)) return undefined;
  return {
    limit: Math.min(MAX_CONCURRENT_DELEGATES, opts.agentSettings?.maxConcurrentDelegates ?? MAX_CONCURRENT_DELEGATES),
    allows: (call) => {
      // Malformed rules make the check throw. The call itself then reports that.
      try { return (permissionMode === "bypass" || !permissions.mayAsk(tool, true)) && isReadOnlyHelper(call, context); }
      catch { return false; }
    },
  };
}

/**
 * Whether this `task` call starts a helper that can only read and never has to ask the user: no file changes, no commands, no MCP
 * or unknown tools, no helpers of its own. While it overlaps it gets no MCP servers either (runSubagentTask), so its tools stay
 * the built-in ones checked here, whatever a server offers later.
 */
function isReadOnlyHelper(call: ProviderToolCall, { opts, permissionMode, permissions, plan, hooks, tools }: LoopContext): boolean {
  // Hooks are commands. They run for the helper's calls too, and one may turn this call into another helper's.
  if (hooks.hasAny()) return false;
  const def = opts.subagents?.find((item) => item.name === call.args.agent);
  if (!def) return false;
  const policy = subagentPolicy(def, permissionMode, opts.allowedTools);
  const planned = policy.permissionMode === "plan";
  // A tool goes by the name in its spec, whatever key it is registered under (prepareTools).
  const builtin = [...TOOL_REGISTRY.values()];
  // Outside plan mode a helper without a tool list gets every tool.
  const listed = policy.allowedTools ?? (planned ? builtin.map((spec) => spec.name) : undefined);
  if (!listed) return false;
  // Plan mode refuses everything else on the list, and only a helper marked canDelegate gets `task` (SubagentManager).
  const usable = listed.filter((name) => planned ? plan.isAllowed(name, "plan") : name !== "task" || def.canDelegate === true);
  return usable.every((name) => READ_ONLY_TOOLS.has(name) &&
    tools.every(({ spec, source }) => spec.name !== name || source === "builtin") &&
    // A denial or pause at a helper's question must still skip the calls after it, and the terminal shows one question at a time.
    !builtin.some((spec) => spec.name === name && spec.approval === "always") && (policy.permissionMode === "bypass" || !permissions.mayAsk(name, true)));
}
