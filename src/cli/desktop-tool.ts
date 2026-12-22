import type { PenguinConfig } from "../config/index.js";
import { runStandaloneTool } from "../core/loop.js";
import { readRuntimeSettings } from "../runtime/settings.js";
import { SubagentManager } from "../subagents/manager.js";
import { DEFAULT_SUBAGENTS } from "../subagents/index.js";
import { TOOL_REGISTRY } from "../tools/index.js";
import { jsonLine, type Ctx } from "./args.js";
import { buildSecurity, connectConfiguredMcp, prepareProvider, runtimePlugins } from "./runtime.js";

export async function desktopToolCommand(ctx: Ctx, config: PenguinConfig): Promise<number> {
  const plugins = await runtimePlugins(ctx);
  const security = await buildSecurity(ctx, config, undefined, plugins.hooks, plugins.pluginRoots);
  const runtime = readRuntimeSettings(config.agent, config.projectContext);
  const desktop = ctx.desktop!;
  const mcp = await connectConfiguredMcp(ctx, config, security.sandbox, desktop.signal, plugins.mcpServers);
  try {
    if (desktop.listTools) {
      jsonLine(ctx.stdout, [...TOOL_REGISTRY.values(), ...(await mcp?.tools() ?? [])]);
      if (mcp && desktop.onMcpResources) {
        await Promise.all(mcp.list().map(async (name) => {
          try {
            const result = await mcp.get(name)!.listResources();
            if (result.resources.length || result.truncated) {
              desktop.onMcpResources?.(name, { ...result, resources: result.resources.map(({ name, mimeType }) => ({ name, mimeType })) });
            }
          } catch (error) {
            await desktop.ui?.onEvent({ type: "log", data: `MCP resources unavailable: ${name}: ${error instanceof Error ? error.message : "List failed"}` });
          }
        }));
      }
      return 0;
    }
    const call = desktop.tool!;
    const prepared = call.name === "task" ? await prepareProvider(ctx, config) : undefined;
    const result = await runStandaloneTool(call, {
      workspace: ctx.workspace,
      agentSettings: runtime.agent,
      projectContext: runtime.project,
      penguinHome: ctx.penguinHome,
      conversations: { penguinHome: ctx.penguinHome, projectId: desktop.projectId },
      sources: desktop.sources,
      prompt: call.name === "task" ? String(call.args.prompt ?? "") : call.name,
      provider: prepared?.provider,
      model: prepared?.model,
      temperature: config.model?.temperature,
      permissionMode: security.mode,
      permissionEngine: security.permissions,
      sandboxManager: security.sandbox,
      hookManager: security.hooks,
      memoryManager: security.memory,
      memoryDirectory: desktop.memoryDirectory,
      mcpManager: mcp,
      subagentManager: prepared ? new SubagentManager() : undefined,
      subagents: prepared ? [...DEFAULT_SUBAGENTS, ...plugins.agents] : undefined,
      approveTool: desktop.approveTool,
      signal: desktop.signal,
      ui: desktop.ui,
    });
    jsonLine(ctx.stdout, { type: "tool_result", tool: call.name, ...result });
    return result.error ? 1 : 0;
  } finally {
    await mcp?.closeAll().catch(() => undefined);
  }
}

