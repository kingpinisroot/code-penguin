// PENGUIN: The tools a run gives its agent: MCP servers, Penguin's shell for external runtimes, delegation, artifacts,
// memory drafts, questions and secrets; Git is in agent-git.ts. Everything opened for a run is closed or revoked with it.
import { DEFAULT_SUBAGENTS } from "../cli.js";
import type { PenguinConfig } from "../config/index.js";
import type { HostToolProvider } from "../core/loop.js";
import { configuredTarget } from "../llm/registry.js";
import { McpManager } from "../mcp/client.js";
import type { McpServerDef } from "../mcp/index.js";
import { PermissionEngine } from "../permissions/engine.js";
import type { PermissionRule } from "../permissions/index.js";
import { activePluginComponents } from "../plugins/index.js";
import { EXTERNAL_RUNTIME_IDS, type AgentRuntime, type RuntimeMcpHttpServer, type RuntimeOrchestratorMcp, type RuntimeTurn } from "../runtime/agent.js";
import { hookId } from "../runtime/capabilities.js";
import { isReservedOrchestratorName, PENGUIN_SHELL_RUNTIMES, SHELL_TOOL_SPEC } from "../runtime/orchestrator-tools.js";
import { defaultRuntime, runtimes } from "../runtime/registry.js";
import { runtimeExecutable } from "../runtime/rpc.js";
import { createRuntimeSandbox } from "../sandbox/manager.js";
import { createAgentGit } from "./agent-git.js";
import { desktopTools, externalDesktopTools, externalShellTools, type ChatSecrets, type DesktopToolBinding,
  type ExternalShell } from "./agent-tools.js";
import type { Artifact } from "./artifacts.js";
import { delegateMcpLoader } from "./delegate-mcp.js";
import { draftView } from "./memory-drafts-api.js";
import { createRunOrchestrator, groupNativeProviders, ORCHESTRATOR_MCP_NAME, ORCHESTRATOR_MCP_PATH, ORCHESTRATOR_TOOL_NAMES,
  policySecurity, type NativeChildSecurity, type RunOrchestrator } from "./orchestrator.js";
import { desktopTarget } from "./providers.js";
import { createAskUser, type RunApprovals, type RunSecrets } from "./runs-api-interaction.js";
import type { ActiveRun } from "./runs-api-types.js";
import { mcpShareRuntimes } from "./runtime-mcp.js";
import { modelSelection, providerModels } from "./runtime-plan.js";
import { MAX_PROXIED_STDIO_PER_RUN, type StdioMcpProxyRegistration } from "./stdio-mcp-proxy.js";

// ---- MCP servers ----------------------------------------------------------------

/** The MCP servers this run connects or serves: its runtime's, and those of Penguin delegates of an external lead. */
function createRunMcp(run: ActiveRun) {
  const { ctx, plan, send, scrub } = run;
  const { host, penguinHome, stdioMcpProxies, runtimeMcp } = ctx;
  const { pathname, runtime, runWorkspace, runPrefs, config, capabilitiesOf, capabilityIds } = plan;
  const { policy, approval } = plan.turn;
  let cleanupStdioProxies: (() => Promise<void>) | undefined;
  // Penguin delegates of an external lead use this run's local Penguin MCP
  // servers. They connect once, on the first delegation, and close with the run.
  const delegateMcp = delegateMcpLoader<McpManager>(run.signal);
  const ensureDelegateMcp = (security: NativeChildSecurity) => delegateMcp.ensure(async () => {
    const prepared = await runtimeMcp(defaultRuntime, capabilitiesOf(defaultRuntime), runWorkspace, config.mcpServers,
      (name, reason) => {
        const text = `MCP unavailable: ${name}. ${reason ?? "Its saved credential could not be unlocked."}`;
        send("log", text);
        send("warning", text);
      });
    run.addSecrets(prepared.secrets);
    const defs: Record<string, McpServerDef> = Object.fromEntries(Object.entries(prepared.local ?? {})
      .map(([name, entry]) => [name, { ...entry, name }]));
    if (!Object.values(defs).some((entry) => !entry.disabled) || run.signal.aborted) return { secrets: prepared.secrets };
    const manager = new McpManager();
    try {
      const result = await manager.connectAll(defs, { env: security.sandboxManager.sanitizeEnv(process.env),
        sandbox: security.sandboxManager, signal: run.signal });
      if (!run.signal.aborted) {
        for (const failure of result.errors) send("log", scrub(`MCP unavailable: ${failure.server}: ${failure.error}`));
      }
    } catch (error) {
      await manager.closeAll().catch(() => undefined);
      throw error;
    }
    return { manager, secrets: prepared.secrets };
  });
  const nativeSecurity = async (): Promise<NativeChildSecurity> => {
    // Delegates follow the hook switches captured with this run, like a Penguin lead.
    const switches = capabilitiesOf(defaultRuntime);
    const security = await policySecurity(policy, { ...config, hooks: config.hooks?.filter((hook) => switches.has(hookId(hook))) }, runWorkspace, penguinHome, process.env, { approval });
    if (runtime.id === defaultRuntime.id || delegateMcp.closed ||
        !security.sandboxManager.permitsExternalMcp()) return security;
    const loaded = await ensureDelegateMcp(security);
    return { ...security, ...(loaded.manager ? { mcpManager: loaded.manager } : {}), secrets: loaded.secrets };
  };
  /**
   * Shared local (stdio) MCP servers for a shared-https runtime, served
   * through this run's loopback proxy slots. `proxiedStdio` comes from the
   * desktop's own servers (runPrefs.mcp), never from repository configuration,
   * after the capability, opt-in and credential checks of prepareRuntimeMcp.
   * The servers start inside a sandbox built from this run's policy, and only
   * when that sandbox allows external MCP. `cleanup` revokes every slot.
   */
  const proxyStdioMcp = async (target: AgentRuntime, proxiedStdio: NonNullable<PenguinConfig["mcpServers"]>,
    secrets: readonly string[], signal: AbortSignal, notice: (text: string) => void) => {
    const servers: RuntimeMcpHttpServer[] = [];
    const tokens: string[] = [];
    const registrations: StdioMcpProxyRegistration[] = [];
    const cleanup = async () => { await Promise.all(registrations.splice(0).map((item) => item.revoke())); };
    const entries = Object.entries(proxiedStdio).filter(([name, server]) => target.mcp === "shared-https" &&
      !isReservedOrchestratorName(name) && !server.disabled && (mcpShareRuntimes(server) as string[]).includes(target.id));
    if (!entries.length || signal.aborted) return { servers, secrets: tokens, cleanup };
    const runSandbox = createRuntimeSandbox(config.sandbox, runWorkspace, penguinHome, policy === "read-only",
      policy === "full-access" ? "off" : "workspace-write");
    if (!runSandbox.permitsExternalMcp()) {
      notice(`Local MCP servers were not shared with ${target.label}: this run's sandbox does not allow external MCP servers.`);
      return { servers, secrets: tokens, cleanup };
    }
    if (entries.length > MAX_PROXIED_STDIO_PER_RUN) {
      notice(`Only the first ${MAX_PROXIED_STDIO_PER_RUN} shared local MCP servers are available to ${target.label} in this run.`);
    }
    try {
      for (const [name, server] of entries.slice(0, MAX_PROXIED_STDIO_PER_RUN)) {
        const registration = stdioMcpProxies.register({ name, server: { ...server, name }, sandbox: runSandbox, secrets, signal });
        registrations.push(registration);
        tokens.push(registration.token, `Bearer ${registration.token}`);
        servers.push({ type: "http", name, url: `http://${host}${registration.path}`,
          headers: [{ name: "Authorization", value: `Bearer ${registration.token}` }] });
      }
    } catch (error) {
      await cleanup();
      throw error;
    }
    return { servers, secrets: tokens, cleanup };
  };
  return {
    nativeSecurity, proxyStdioMcp,
    /** Unlocks the servers of the run's own runtime: `local` ones Penguin connects itself, and `servers` for a vendor runtime. */
    async connect() {
      // Penguin can authenticate harness-configured servers too. Vendor sharing
      // remains limited to explicit desktop assignments.
      const servers = runtime.mcp === "local" ? config.mcpServers : runPrefs.mcp;
      const mcp = await runtimeMcp(runtime, capabilityIds, runWorkspace, servers, (name, reason) => {
        if (pathname === "/api/tools") send("mcp_connection", { name, status: "credential-unavailable" });
        const text = `MCP unavailable: ${name}. ${reason ?? "Its saved credential could not be unlocked."}`;
        send("log", text);
        send("warning", text);
      });
      run.addSecrets(mcp.secrets);
      const proxied = await proxyStdioMcp(runtime, mcp.proxiedStdio, mcp.secrets, run.signal, (text) => send("log", text));
      cleanupStdioProxies = proxied.cleanup;
      run.addSecrets(proxied.secrets);
      return { local: mcp.local, servers: [...mcp.shared, ...proxied.servers], secrets: mcp.secrets };
    },
    async close() {
      await delegateMcp.close().catch(() => undefined);
      await cleanupStdioProxies?.().catch(() => undefined);
    },
  };
}

type RunMcp = ReturnType<typeof createRunMcp>;

// ---- Shell ----------------------------------------------------------------------

/** Chats and delegates can replace the vendor shell only with a fully enforced Penguin sandbox. */
function createRunShell({ ctx, plan }: ActiveRun, chatSecrets: ChatSecrets | undefined) {
  const { penguinHome } = ctx;
  const { runWorkspace, config } = plan;
  const { policy, permissionPreset, approval } = plan.turn;
  return {
    async penguinShellFor(runtimeId: string, approveShell: ExternalShell["approve"], trusted?: boolean): Promise<ExternalShell | undefined> {
      if (!PENGUIN_SHELL_RUNTIMES.has(runtimeId) || policy === "full-access") return undefined;
      // Muse skips ACP-supplied MCP servers in folders it doesn't trust.
      if (runtimeId === "muse" && trusted !== true) return undefined;
      const shellSandbox = createRuntimeSandbox(config.sandbox, runWorkspace, penguinHome, policy === "read-only", "workspace-write");
      // A workspace a Penguin run could not use (such as the home folder) keeps the runtime's own shell too.
      if (shellSandbox.enforcement().status !== "full" ||
        !await shellSandbox.validateWorkspace().then(() => true, () => false)) return undefined;
      return { workspace: runWorkspace, sandbox: shellSandbox, approve: approveShell,
        ...(chatSecrets ? { secretEnvironment: chatSecrets.environment } : {}),
        // The explicit presets never prompt: the sandbox is the boundary (resolvePermissionPreset).
        prompts: permissionPreset !== "read-only" && permissionPreset !== "workspace-write" && approval !== "bypass" };
    },
    shellPermissions: () => new PermissionEngine((config.permissions?.rules ?? []) as PermissionRule[],
      config.permissions?.default ?? "ask", process.env),
  };
}

type RunShell = ReturnType<typeof createRunShell>;

// ---- Delegation -----------------------------------------------------------------

/**
 * Cross-runtime delegation (src/desktop/orchestrator.ts): chat runs only,
 * one level deep. Delegates inherit this run's policy and approvals.
 */
function createDelegation(run: ActiveRun, { nativeSecurity, proxyStdioMcp }: RunMcp, { penguinShellFor, shellPermissions }: RunShell,
  { interact, approve }: RunApprovals, canEdit: RuntimeTurn["canEdit"]): RunOrchestrator {
  const { ctx, plan, slot, send } = run;
  const { settings, host, penguinHome, subagentTranscripts, orchestrators, runtimeMcp } = ctx;
  const { runtime, savedChat, regenerateAt, project, runWorkspace, runPrefs, config, runSettings, plugins, capabilitiesOf,
    capabilityIds, agents } = plan;
  const { policy, providerTarget, runtimeSelection, runReasoning } = plan.turn;
  const externals = project.workspace ? Object.fromEntries(EXTERNAL_RUNTIME_IDS.map((runtimeId) => [runtimeId, runtimes[runtimeId]])) : {};
  const parentModel = runtime.id === defaultRuntime.id
    ? providerTarget?.profileId ? { provider: providerTarget.profileId, model: providerTarget.model }
      : (({ provider, model }) => ({ provider, model }))(modelSelection(config, runPrefs, savedChat.model ?? undefined))
    : { model: runtimeSelection?.model };
  return createRunOrchestrator({
    parent: { runtime: runtime.id, ...parentModel,
      effort: runtime.id === defaultRuntime.id ? runReasoning?.effective : runtimeSelection?.effort },
    policy, workspace: runWorkspace, trusted: () => ctx.assertReviewed(runWorkspace), signal: run.signal, sessionId: () => slot.sessionId,
    transcripts: subagentTranscripts, canEdit, interact, approve,
    nativeProviders: async () => groupNativeProviders(providerModels(config, runPrefs), runPrefs.providers ?? []),
    nativeTarget: (provider, model) => {
      const profile = runPrefs.providers?.find((item) => item.id === provider);
      if (profile) return profile.models.includes(model) ? desktopTarget(profile, model, settings.preferences?.key) : undefined;
      if (modelSelection(config, runPrefs).provider !== provider) return undefined;
      return configuredTarget(config.model?.provider === provider ? { ...config.model, name: model, model }
        : { provider, name: model, model });
    },
    agents: [...DEFAULT_SUBAGENTS, ...activePluginComponents(plugins.filter(({ id }) => capabilityIds.has(`plugin:${id}`))).agents]
      .filter(({ name }) => !Array.isArray(agents) || agents.includes(name)),
    runtimes: externals,
    installed: async (item) => !item.command || Boolean(await runtimeExecutable(item.command, item.searchDirectories)),
    sharedMcp: async (item, signal) => {
      const shared = await runtimeMcp(item, capabilitiesOf(item), runWorkspace, runPrefs.mcp, () => undefined);
      run.addSecrets(shared.secrets);
      const proxied = await proxyStdioMcp(item, shared.proxiedStdio, shared.secrets, signal, (text) => send("log", text));
      run.addSecrets(proxied.secrets);
      return { servers: [...shared.shared, ...proxied.servers], secrets: [...shared.secrets, ...proxied.secrets],
        cleanup: proxied.cleanup };
    },
    // A delegate's shell is served on its own token, without delegation (OrchestratorEndpoint).
    penguinShell: async (item, signal, approveDelegate, trusted) => {
      const shell = await penguinShellFor(item.id, approveDelegate, trusted);
      if (!shell) return undefined;
      const registration = orchestrators.register({ tools: externalShellTools(shell, shellPermissions(), signal),
        addSecrets: (secrets) => run.orchestrator?.addSecrets(secrets), scrub: (value) => run.orchestrator?.scrub(value) ?? value }, signal);
      run.knownSecrets.push(registration.token, `Bearer ${registration.token}`);
      return { revoke: registration.revoke, mcp: { name: ORCHESTRATOR_MCP_NAME, url: `http://${host}${ORCHESTRATOR_MCP_PATH}`,
        token: registration.token, toolNames: [SHELL_TOOL_SPEC.name] } };
    },
    nativeSecurity, controls: slot.subagents.controls,
    maxConcurrent: runSettings.agent.maxConcurrentDelegates,
    // The run delivers background results to the lead and waits for them before it ends. A regenerated answer
    // has no turn to receive them in, so its delegates finish before the call returns.
    background: regenerateAt === undefined,
    context: { agentSettings: runSettings.agent, projectContext: runSettings.project, penguinHome },
  });
}

// ---- Desktop tools --------------------------------------------------------------

/** Shows an artifact in the run's stream and in the project's workbench. */
export function publishArtifact({ id, ctx, plan, send }: ActiveRun, action: "created" | "updated", artifact: Artifact,
  toolCallId: string | null): void {
  const { content, ...meta } = artifact;
  send("artifact", { action, runId: id, sessionId: artifact.sessionId, toolCallId, artifact: meta, content });
  ctx.broadcast(plan.projectId, ctx.artifactEvent(artifact.sessionId, action, artifact));
}

/**
 * Chat runs may create artifacts and propose memory drafts. Both land in
 * application storage; only the user can accept a draft.
 */
function createToolBinding(run: ActiveRun, chatSecrets: ChatSecrets | undefined): DesktopToolBinding {
  const { id, ctx, plan, slot, send, scrub } = run;
  const { penguinHome, artifactStore, memoryDrafts, broadcast, draftEvent } = ctx;
  const { project, projectId, runWorkspace } = plan;
  return {
    runId: id, projectId, memoryWorkspace: project.workspace, sessionId: () => slot.sessionId,
    artifacts: artifactStore, drafts: memoryDrafts, scrub, ...(chatSecrets ? { secrets: chatSecrets } : {}),
    conversations: () => ({ workspace: runWorkspace, conversations: { penguinHome, projectId, sessionId: slot.sessionId } }),
    onArtifact: (action, artifact, toolCallId) => publishArtifact(run, action, artifact, toolCallId),
    onDraft: (draft, duplicate, toolCallId) => {
      send("memory_draft", { action: "proposed", runId: id, sessionId: slot.sessionId ?? null, projectId, toolCallId, duplicate,
        draft: draftView(draft, project.workspace) });
      if (!duplicate) broadcast(projectId, draftEvent("proposed", draft));
    },
  };
}

/** The run's tools. Nothing starts before `open`; `close` ends whatever was opened, also after a failure halfway. */
export function createRunTools(run: ActiveRun) {
  const { ctx, plan } = run;
  const { host, orchestrators } = ctx;
  const { isChatRun, runtime } = plan;
  const mcp = createRunMcp(run);
  let revokeOrchestrator: (() => void) | undefined;
  return {
    /** Sets up delegation and the desktop tools: `hostTools` for Penguin, `orchestratorMcp` for vendors that reach tools over MCP. */
    async open(approvals: RunApprovals, { chatSecrets, forms }: RunSecrets, canEdit: RuntimeTurn["canEdit"]): Promise<{
      hostTools?: HostToolProvider; orchestratorMcp?: RuntimeOrchestratorMcp }> {
      const museChat = isChatRun && runtime.id === "muse";
      const trusted = museChat && await ctx.assertReviewed(plan.runWorkspace);
      if (museChat && trusted !== true) return {};
      const shell = createRunShell(run, chatSecrets);
      if (isChatRun) {
        run.orchestrator = createDelegation(run, mcp, shell, approvals, canEdit);
        // Secrets entered in earlier runs of this chat are scrubbed from delegate output too.
        run.orchestrator.addSecrets(forms());
      }
      const { orchestrator } = run;
      const toolBinding = createToolBinding(run, chatSecrets);
      const git = createAgentGit(run);
      const hostTools = isChatRun && runtime.id === defaultRuntime.id
        ? desktopTools({ ...toolBinding, orchestrator, ask: createAskUser(approvals), ...(git ? { git } : {}) }) : undefined;
      if (orchestrator && runtime.id !== defaultRuntime.id) {
        orchestrator.attachTools?.(externalDesktopTools(toolBinding, shell.shellPermissions(), run.signal,
          await shell.penguinShellFor(runtime.id, approvals.approve, trusted)));
      }
      // Vendor runtimes that reach tools over MCP get a loopback server with a
      // bearer token for this run only; Codex receives dynamic tools instead.
      let orchestratorMcp: RuntimeOrchestratorMcp | undefined;
      if (orchestrator && (runtime.mcp === "shared-https" || runtime.id === "claude")) {
        const registration = orchestrators.register(orchestrator, run.signal);
        revokeOrchestrator = registration.revoke;
        run.knownSecrets.push(registration.token, `Bearer ${registration.token}`);
        orchestratorMcp = { name: ORCHESTRATOR_MCP_NAME, url: `http://${host}${ORCHESTRATOR_MCP_PATH}`, token: registration.token,
          toolNames: [...ORCHESTRATOR_TOOL_NAMES, ...(orchestrator.tools?.specs.map(({ name }) => name) ?? [])] };
      }
      return { hostTools, orchestratorMcp };
    },
    connectMcp: mcp.connect,
    /** Stops the delegates, revokes the run's tokens and closes its MCP servers. */
    async close(): Promise<void> {
      revokeOrchestrator?.();
      run.orchestrator?.close();
      await mcp.close();
    },
  };
}
