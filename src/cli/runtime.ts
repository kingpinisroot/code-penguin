import { hookId } from "../runtime/capabilities.js";
import { createInterface } from "node:readline/promises";
import { DEFAULT_CONFIG, loadConfig, readProjectSettings, untrustedProjectSettings, type PenguinConfig, type SandboxMode } from "../config/index.js";
import { configuredTarget, createProviderRoute, type LlmProvider, type ProviderSpec } from "../llm/registry.js";
import { PermissionEngine } from "../permissions/engine.js";
import type { PermissionRule } from "../permissions/index.js";
import { createRuntimeSandbox, type SandboxManager } from "../sandbox/manager.js";
import { HookManager } from "../hooks/manager.js";
import { HOOK_EVENTS, type HookDef, type HookEvent } from "../hooks/index.js";
import { MemoryFileManager } from "../memory/filesystem.js";
import { McpManager } from "../mcp/client.js";
import type { McpServerDef } from "../mcp/index.js";
import { NullUI, type Ui } from "../ui/index.js";
import { TTYUI } from "../ui/tty.js";
import type { ToolApprover, PermissionMode } from "../core/loop.js";
import { activePluginComponents, PluginRegistry } from "../plugins/index.js";
import { boolFlag, line, maxTokensFlag, stringFlag, write, type CliOutput, type Ctx } from "./args.js";

/* -------------------------------------------------------------------------- */
/* Config/runtime construction                                                 */
/* -------------------------------------------------------------------------- */

export function trustsProject(ctx: Ctx) {
  return boolFlag(ctx.flags, "trust-project") || /^(?:1|true|yes)$/i.test(ctx.env.PENGUIN_TRUST_PROJECT ?? "");
}

export async function readConfig(ctx: Ctx): Promise<PenguinConfig> {
  const trustProject = trustsProject(ctx);
  const config = await loadConfig({
    workspace: ctx.workspace,
    penguinHome: ctx.penguinHome,
    profile: stringFlag(ctx.flags, "profile"),
    trustProject,
    overrides: ctx.desktop?.overrides,
    env: ctx.env,
  });
  if (!trustProject && !ctx.trustWarned) {
    ctx.trustWarned = true;
    try {
      const raw = await readProjectSettings(ctx.workspace);
      const parsed = raw ? JSON.parse(raw) as Partial<PenguinConfig> : {};
      const ignored = untrustedProjectSettings(parsed);
      if (ignored.length > 0) {
        line(
          ctx.stderr,
          `warning: ignored security-sensitive project settings (${ignored.join(", ")}); ` +
            "use --trust-project only after reviewing this repository",
        );
      }
    } catch {
      // Missing/malformed project files are handled by loadConfig.
    }
  }
  const ids = ctx.desktop?.capabilityIds;
  if (ids) {
    config.hooks = config.hooks?.filter((hook) => ids.has(hookId(hook)));
    config.skills = config.skills?.filter((skill) => ids.has(`skill:${skill.id}`));
    config.mcpServers = Object.fromEntries(Object.entries(config.mcpServers ?? {}).filter(([name]) => ids.has(`mcp:${name}`)));
  }
  return config;
}

export function providerSpec(
  ctx: Ctx,
  config: PenguinConfig,
): ProviderSpec {
  const configuredProvider = config.model?.provider;
  const provider = (stringFlag(ctx.flags, "provider") ??
    configuredProvider ??
    DEFAULT_CONFIG.model?.provider) as ProviderSpec["provider"];
  // A provider override must not silently inherit the configured provider's
  // endpoint, API-key variable, or model name.
  const sameProvider = provider === configuredProvider;
  if (sameProvider && stringFlag(ctx.flags, "profile")?.startsWith("code-penguin-connect-") &&
      config.model?.apiKeyEnv && !ctx.env[config.model.apiKeyEnv]?.trim()) {
    throw new Error(`Set ${config.model.apiKeyEnv} before using this provider connection.`);
  }
  return {
    provider,
    baseUrl: stringFlag(ctx.flags, "base-url") ?? (sameProvider ? config.model?.baseUrl : undefined),
    model:
      stringFlag(ctx.flags, "model") ??
      (sameProvider ? config.model?.name : undefined),
    name: sameProvider ? config.model?.name : undefined,
    apiKeyEnv: sameProvider ? config.model?.apiKeyEnv : undefined,
    timeoutMs: sameProvider ? config.model?.timeoutMs : undefined,
    maxTokens: maxTokensFlag(ctx.flags) ?? (sameProvider ? config.model?.maxTokens : undefined),
  };
}

export interface PreparedProvider {
  provider: LlmProvider;
  model: string;
}

export async function prepareProvider(ctx: Ctx, config: PenguinConfig): Promise<PreparedProvider> {
  const env = ctx.env as NodeJS.ProcessEnv;
  return createProviderRoute(ctx.desktop?.providerTarget ?? configuredTarget(ctx.desktop?.provider ?? providerSpec(ctx, config), env),
    ctx.desktop?.fallbackTargets ?? (config.model?.fallbacks ?? []).map((target) => configuredTarget(target, env)));
}

export function permissionMode(ctx: Ctx, config: PenguinConfig): PermissionMode {
  const value =
    stringFlag(ctx.flags, "permission-mode") ??
    stringFlag(ctx.flags, "mode") ??
    config.permissions?.mode ??
    "default";
  if (!["default", "plan", "accept-edits", "bypass"].includes(value)) {
    throw new Error(`unknown permission mode: ${value}`);
  }
  return value as PermissionMode;
}

export function sandboxMode(ctx: Ctx, config: PenguinConfig): SandboxMode {
  const value =
    stringFlag(ctx.flags, "sandbox") ??
    stringFlag(ctx.flags, "sandbox-mode") ??
    config.sandbox?.mode ??
    "workspace-write";
  if (!["off", "read-only", "workspace-write"].includes(value)) {
    throw new Error(`unknown sandbox mode: ${value}`);
  }
  return value as SandboxMode;
}

export interface RuntimeSecurity {
  permissions: PermissionEngine;
  sandbox: SandboxManager;
  hooks: HookManager;
  memory: MemoryFileManager;
  mode: PermissionMode;
  sandboxMode: SandboxMode;
}

export async function buildSecurity(
  ctx: Ctx,
  config: PenguinConfig,
  forcedMode?: PermissionMode,
  pluginHooks: HookDef[] = [],
  pluginRoots: readonly string[] = [],
): Promise<RuntimeSecurity> {
  const mode = forcedMode ?? permissionMode(ctx, config);
  const rules = (config.permissions?.rules ?? []) as PermissionRule[];
  const permissions = new PermissionEngine(rules, config.permissions?.default ?? "ask", ctx.env as NodeJS.ProcessEnv);
  // Active plugin directories are readable (never writable) so plugin agents,
  // hooks and MCP servers can reach their own files.
  const sandbox = createRuntimeSandbox(config.sandbox, ctx.workspace, ctx.penguinHome, mode === "plan", sandboxMode(ctx, config),
    pluginRoots);
  const hooks = new HookManager({ env: sandbox.sanitizeEnv(ctx.env as NodeJS.ProcessEnv), sandbox, workspace: ctx.workspace });
  const validEvents = new Set<HookEvent>(HOOK_EVENTS);
  await hooks.loadHooks(
    [...(config.hooks ?? []), ...pluginHooks]
      .filter((hook) => validEvents.has(hook.event as HookEvent))
      .map((hook) => ({ ...hook, event: hook.event as HookEvent })),
  );
  return {
    permissions,
    sandbox,
    hooks,
    memory: new MemoryFileManager(ctx.desktop?.memoryDirectory),
    mode,
    sandboxMode: sandbox.getMode(),
  };
}

export function mcpDefs(config: PenguinConfig): Record<string, McpServerDef> {
  const defs: Record<string, McpServerDef> = {};
  for (const [name, entry] of Object.entries(config.mcpServers ?? {})) {
    defs[name] = { ...entry, name };
  }
  return defs;
}

export async function connectConfiguredMcp(
  ctx: Ctx,
  config: PenguinConfig,
  sandbox: SandboxManager,
  signal?: AbortSignal,
  pluginServers: Record<string, McpServerDef> = {},
): Promise<McpManager | undefined> {
  // Plugin servers are namespaced (plugin-<id>-<name>); configured servers win on a clash.
  const defs = { ...pluginServers, ...mcpDefs(config) };
  if (ctx.desktop?.listTools && ctx.desktop.mcpProbe) {
    for (const name of Object.keys(defs)) if (name !== ctx.desktop.mcpProbe) delete defs[name];
  }
  if (!Object.values(defs).some((entry) => !entry.disabled)) return undefined;
  if (!sandbox.permitsExternalMcp()) {
    if (ctx.desktop?.listTools) {
      for (const [name, server] of Object.entries(defs)) if (!server.disabled) ctx.desktop.onMcpConnection?.(name, "blocked");
    }
    const detail = "MCP tools are disabled by the active sandbox policy.";
    if (ctx.desktop?.ui) await ctx.desktop.ui.onEvent({ type: "log", data: detail });
    else line(ctx.stderr, detail);
    return undefined;
  }
  const manager = new McpManager();
  const result = await manager.connectAll(defs, { env: sandbox.sanitizeEnv(ctx.env as NodeJS.ProcessEnv), sandbox, signal });
  if (ctx.desktop?.listTools) {
    for (const name of result.connected) ctx.desktop.onMcpConnection?.(name, "connected");
    for (const { server } of result.errors) ctx.desktop.onMcpConnection?.(server, "unavailable");
  }
  if (ctx.desktop?.ui) {
    for (const failure of result.errors) {
      await ctx.desktop.ui.onEvent({ type: "log", data: `MCP unavailable: ${failure.server}: ${failure.error}` });
    }
  }
  // Keep the run-scoped supervisor even when every initial handshake failed.
  // A later model turn can discover a recovered server. The run owns closeAll.
  if (!boolFlag(ctx.flags, "quiet") && !boolFlag(ctx.flags, "json")) {
    if (result.connected.length) line(ctx.stderr, `MCP connected: ${result.connected.join(", ")}`);
    for (const failure of result.errors) {
      line(ctx.stderr, `MCP unavailable: ${failure.server}: ${failure.error}`);
    }
  }
  return manager;
}

export function makeUi(ctx: Ctx): Ui {
  if (boolFlag(ctx.flags, "json") || boolFlag(ctx.flags, "no-tty")) return new NullUI();
  if (!ctx.stdout.isTTY && !ctx.stderr.isTTY) return new NullUI();
  return new TTYUI(ctx.stdout, ctx.stderr);
}

export async function askLine(ctx: Ctx, prompt: string, target: CliOutput = ctx.stdout): Promise<string> {
  const rl = createInterface({
    input: ctx.stdin,
    output: target,
    terminal: Boolean(ctx.stdin.isTTY && target.isTTY),
  });
  try {
    return await rl.question(prompt);
  } finally {
    rl.close();
  }
}

export function makeApprover(
  ctx: Ctx,
  security: RuntimeSecurity,
): ToolApprover | undefined {
  const interactive = ctx.stdin.isTTY && !boolFlag(ctx.flags, "json") && !boolFlag(ctx.flags, "no-tty");
  const prompt: ToolApprover = async (request) => {
    const preview = JSON.stringify(request.args);
    line(ctx.stderr, "");
    line(ctx.stderr, `Approve ${request.tool}?`);
    line(ctx.stderr, preview.length > 500 ? preview.slice(0, 500) + "..." : preview);
    const answer = await askLine(ctx, "  [y/N] ", ctx.stderr);
    return /^y(es)?$/i.test(answer.trim());
  };
  if (boolFlag(ctx.flags, "yes") || security.mode === "bypass") {
    // A tool that asks every time is never approved by --yes or bypass: without a terminal it does not run.
    return async (request) => request.always ? Boolean(interactive) && prompt(request) : true;
  }
  return interactive ? prompt : undefined;
}


export async function runtimePlugins(ctx: Ctx) {
  const plugins = await new PluginRegistry(ctx.penguinHome).list();
  const ids = ctx.desktop?.capabilityIds;
  const components = activePluginComponents(ids ? plugins.filter(({ id }) => ids.has(`plugin:${id}`)) : plugins);
  // Each plugin hook has its own switch, below the plugin's.
  return ids ? { ...components, hooks: components.hooks.filter((hook) => ids.has(hookId(hook))) } : components;
}
