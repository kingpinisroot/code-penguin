// PENGUIN: agent loop - drives LLM <-> tool execution with M3 integration.
import { PROVIDER_REGISTRY } from "../llm/provider.js";
import type { LlmProvider } from "../llm/provider.js";
import { executeTool } from "../tools/index.js";
import { PermissionEngine } from "../permissions/engine.js";
import { SandboxManager } from "../sandbox/manager.js";
import { HookManager } from "../hooks/manager.js";
import { MemoryFileManager } from "../memory/filesystem.js";

// Import registry to populate it
import "../llm/registry.js";

export interface AgentLoopOptions {
  prompt: string;
  model?: string;
  workspace: string;
  maxTurns?: number;
  permissionEngine?: PermissionEngine;
  sandboxManager?: SandboxManager;
  hookManager?: HookManager;
  memoryManager?: MemoryFileManager;
}

export interface LoopMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  tool_calls?: Array<{ name: string; args: Record<string, unknown> }>;
  tool_call_id?: string;
}

export interface LoopResult {
  messages: LoopMessage[];
  turns: number;
  finalContent: string;
}

export async function runAgentLoop(opts: AgentLoopOptions): Promise<LoopResult> {
  const model = opts.model ?? "mock";
  const maxTurns = opts.maxTurns ?? 10;
  const workspace = opts.workspace;
  const permissions = opts.permissionEngine ?? new PermissionEngine();
  const sandbox = opts.sandboxManager ?? new SandboxManager("workspace-write", [], workspace);
  const hooks = opts.hookManager ?? new HookManager();
  const memory = opts.memoryManager ?? new MemoryFileManager();

  // Load memory files into system prompt context
  const memoryFiles = await memory.loadMemoryFiles(workspace);
  let memoryContext = "";
  for (const [name, content] of Object.entries(memoryFiles)) {
    memoryContext += `\n\n--- ${name} ---\n${content}`;
  }

  // Get provider from registry
  const factory = PROVIDER_REGISTRY[model];
  if (!factory) {
    throw new Error(`Provider not found: ${model}. Available: ${Object.keys(PROVIDER_REGISTRY).join(", ")}`);
  }
  const provider = await factory();

  // Build initial messages with memory context
  const messages: LoopMessage[] = [
    {
      role: "system",
      content: `You are Penguin, an AI agent running in a Linux environment. Workspace: ${workspace}. You have access to tools: bash, readFile, writeFile, glob, grep. Use tools to accomplish tasks.${memoryContext}`,
    },
    { role: "user", content: opts.prompt },
  ];

  let turns = 0;

  while (turns < maxTurns) {
    turns++;

    // Call provider
    const response = await provider.chat({ messages: messages.map(m => ({
      role: m.role,
      content: m.content,
      tool_calls: m.tool_calls,
      tool_call_id: m.tool_call_id,
    })) });

    // Parse response
    const mockResponse = response as { content?: string; tool_calls?: Array<{ name: string; args: Record<string, unknown> }> };
    const content = mockResponse.content ?? "";
    const toolCalls = mockResponse.tool_calls ?? [];

    // Add assistant message
    if (toolCalls.length > 0) {
      messages.push({
        role: "assistant",
        content,
        tool_calls: toolCalls.map(tc => ({ name: tc.name, args: tc.args })),
      });
    } else {
      messages.push({ role: "assistant", content });
      // No tool calls → we're done
      break;
    }

    // Execute each tool call with M3 pipeline
    for (const tc of toolCalls) {
      const toolCallId = `${tc.name}-${turns}-${Math.random().toString(36).slice(2, 8)}`;

      try {
        // 1. Pre-tool hook
        const preHook = await hooks.run("pre_tool", { toolName: tc.name, args: tc.args, turn: turns });
        if (!preHook.allowed) {
          messages.push({ role: "tool", content: `Blocked by hook: ${preHook.error}`, tool_call_id: toolCallId });
          continue;
        }

        // 2. Permission check
        const decision = permissions.checkTool(tc.name, JSON.stringify(tc.args));
        if (decision === "deny") {
          messages.push({ role: "tool", content: `Permission denied for tool: ${tc.name}`, tool_call_id: toolCallId });
          continue;
        }

        // 3. Sandbox validation for file operations
        if (["readFile", "writeFile"].includes(tc.name) && tc.args.path) {
          try {
            sandbox.validatePath(String(tc.args.path));
          } catch (sandboxErr) {
            messages.push({ role: "tool", content: String(sandboxErr), tool_call_id: toolCallId });
            continue;
          }
        }

        // 4. Write guard for read-only sandbox
        if (["writeFile", "bash"].includes(tc.name) && !sandbox.canWrite()) {
          messages.push({ role: "tool", content: "Sandbox: write operations not allowed in read-only mode", tool_call_id: toolCallId });
          continue;
        }

        // 5. Execute tool
        const effectiveArgs = (preHook.transformedData as { args?: Record<string, unknown> })?.args ?? tc.args;
        const result = await executeTool(tc.name, effectiveArgs);

        // 6. Post-tool hook
        await hooks.run("post_tool", { toolName: tc.name, args: effectiveArgs, result, turn: turns });

        messages.push({ role: "tool", content: JSON.stringify(result), tool_call_id: toolCallId });
      } catch (e) {
        const err = e as Error;
        messages.push({ role: "tool", content: `Error: ${err.message}`, tool_call_id: toolCallId });
      }
    }
  }

  // findLast not available in ES2022, use reverse loop
  let finalMsg: LoopMessage | undefined;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === "assistant") {
      finalMsg = messages[i];
      break;
    }
  }
  return {
    messages,
    turns,
    finalContent: finalMsg?.content ?? "",
  };
}
