import { runStandaloneTool } from "../core/loop.js";
import { McpManager } from "../mcp/client.js";
import { boolFlag, jsonLine, line, type Ctx } from "./args.js";
import { buildSecurity, makeApprover, mcpDefs, permissionMode, readConfig, runtimePlugins } from "./runtime.js";

export async function mcpCommand(ctx: Ctx): Promise<number> {
  const config = await readConfig(ctx);
  const defs = mcpDefs(config);
  const sub = ctx.args.shift() ?? "list";
  if (sub === "list" || sub === "ls") {
    const rows = Object.entries(defs).map(([name, def]) => ({
      name,
      transport: def.transport,
      target: def.transport === "stdio" ? [def.command, ...(def.args ?? [])].filter(Boolean).join(" ") : def.url,
      disabled: Boolean(def.disabled),
    }));
    if (boolFlag(ctx.flags, "json")) jsonLine(ctx.stdout, rows);
    else if (rows.length === 0) line(ctx.stdout, "no MCP servers configured");
    else for (const row of rows) line(ctx.stdout, `${row.disabled ? "off" : "on "} ${row.name} (${row.transport}) ${row.target ?? ""}`);
    return 0;
  }
  if (Object.keys(defs).length === 0) throw new Error("no MCP servers configured");

  const plugins = await runtimePlugins(ctx);
  const security = await buildSecurity(ctx, config, undefined, plugins.hooks, plugins.pluginRoots);
  if (!security.sandbox.permitsExternalMcp()) throw new Error("MCP is disabled by the sandbox policy.");
  const manager = new McpManager();
  const controller = new AbortController();
  const interrupt = () => controller.abort();
  process.on("SIGINT", interrupt);
  try {
    const result = await manager.connectAll(defs, {
      env: security.sandbox.sanitizeEnv(ctx.env as NodeJS.ProcessEnv), sandbox: security.sandbox, signal: controller.signal,
    });
    for (const failure of result.errors) line(ctx.stderr, `MCP unavailable: ${failure.server}: ${failure.error}`);
    if (result.connected.length === 0) throw new Error("no MCP servers connected");
    if (sub === "tools") {
      const tools = await manager.tools();
      if (boolFlag(ctx.flags, "json")) jsonLine(ctx.stdout, tools);
      else for (const tool of tools) line(ctx.stdout, `${tool.name}\t${tool.description}`);
      return 0;
    }
    if (sub === "test") {
      const name = ctx.args.shift();
      if (name && !manager.list().includes(name)) throw new Error(`MCP server not connected: ${name}`);
      line(ctx.stdout, `connected: ${manager.list().join(", ")}`);
      for (const tool of await manager.tools()) line(ctx.stdout, `  tool ${tool.name}`);
      return 0;
    }
    if (sub === "call") {
      const tool = ctx.args.shift();
      const rawArgs = ctx.args.join(" ") || "{}";
      if (!tool) throw new Error("mcp call requires a qualified tool name");
      let args: Record<string, unknown>;
      try {
        const parsed = JSON.parse(rawArgs);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("object required");
        args = parsed as Record<string, unknown>;
      } catch {
        throw new Error("mcp call arguments must be a JSON object");
      }
      const call = await runStandaloneTool({ id: "mcp-cli", name: tool, args }, {
        workspace: ctx.workspace, prompt: tool, permissionMode: security.mode, permissionEngine: security.permissions,
        sandboxManager: security.sandbox, hookManager: security.hooks, mcpManager: manager, memoryManager: security.memory,
        approveTool: makeApprover(ctx, security), signal: controller.signal,
      });
      if (call.error) throw new Error(call.error);
      const resultValue = JSON.parse(call.content);
      if (boolFlag(ctx.flags, "json")) jsonLine(ctx.stdout, resultValue);
      else for (const block of resultValue.content) {
        line(ctx.stdout, block.type === "text" ? block.text : JSON.stringify(block));
      }
      return resultValue.isError ? 1 : 0;
    }
    throw new Error(`unknown mcp command: ${sub}`);
  } finally {
    process.off("SIGINT", interrupt);
    await manager.closeAll();
  }
}

