// PENGUIN: The tools a run gives its agent: MCP servers, Penguin's shell for external runtimes, delegation, artifacts,
// memory drafts, questions, secrets and Git. Everything opened for a run is closed or revoked with it.
import { realpath } from "node:fs/promises";
import { DEFAULT_SUBAGENTS } from "../cli.js";
import type { PenguinConfig } from "../config/index.js";
import type { HostToolProvider } from "../core/loop.js";
import { configuredTarget } from "../llm/registry.js";
import { McpManager } from "../mcp/client.js";
import type { McpServerDef } from "../mcp/index.js";
import { PermissionEngine } from "../permissions/engine.js";
import type { PermissionRule } from "../permissions/index.js";
import { activePluginComponents } from "../plugins/index.js";
import { EXTERNAL_RUNTIME_IDS, type AgentRuntime, type RuntimeMcpHttpServer, type RuntimeOrchestratorMcp } from "../runtime/agent.js";
import { hookId } from "../runtime/capabilities.js";
import { isReservedOrchestratorName, PENGUIN_SHELL_RUNTIMES, SHELL_TOOL_SPEC } from "../runtime/orchestrator-tools.js";
import { defaultRuntime, runtimes } from "../runtime/registry.js";
import { runtimeExecutable } from "../runtime/rpc.js";
import { createRuntimeSandbox } from "../sandbox/manager.js";
import { desktopTools, externalDesktopTools, externalShellTools, type AgentGit, type ChatSecrets, type DesktopToolBinding,
  type ExternalShell } from "./agent-tools.js";
import type { Artifact } from "./artifacts.js";
import { delegateMcpLoader } from "./delegate-mcp.js";
import { gitCommit, gitCommitPreview, gitPullRequest, gitPush, gitStage, type GitWriteScope } from "./git-write.js";
import { draftView } from "./memory-drafts-api.js";
import { createRunOrchestrator, groupNativeProviders, ORCHESTRATOR_MCP_NAME, ORCHESTRATOR_MCP_PATH, ORCHESTRATOR_TOOL_NAMES,
  policySecurity, type NativeChildSecurity, type RunOrchestrator } from "./orchestrator.js";
import { desktopTarget } from "./providers.js";
import { createAskUser, type RunApprovals, type RunSecrets } from "./runs-api-interaction.js";
import type { ActiveRun } from "./runs-api-types.js";
import { mcpShareRuntimes } from "./runtime-mcp.js";
import { modelSelection, providerModels } from "./runtime-plan.js";
import { MAX_PROXIED_STDIO_PER_RUN, type StdioMcpProxyRegistration } from "./stdio-mcp-proxy.js";
import { WorkbenchError } from "./workbench.js";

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
      (name) => send("log", `MCP unavailable: ${name}. Its saved credential could not be unlocked.`));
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
      const mcp = await runtimeMcp(runtime, capabilityIds, runWorkspace, servers, (name) => {
        if (pathname === "/api/tools") send("mcp_connection", { name, status: "credential-unavailable" });
        send("log", `MCP unavailable: ${name}. Its saved credential could not be unlocked.`);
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

/**
 * Claude Code and OpenCode have no working OS sandbox of their own here, and Antigravity asks for
 * every command: in a chat and in its delegates their shell is replaced by Penguin's, which runs
 * in the same sandbox as a Penguin run. Without a fully enforced sandbox they keep their own
 * shell, which asks for every command.
 */
function createRunShell({ ctx, plan }: ActiveRun, chatSecrets: ChatSecrets | undefined) {
  const { penguinHome } = ctx;
  const { runWorkspace, config } = plan;
  const { policy, permissionPreset, approval } = plan.turn;
  return {
    async penguinShellFor(runtimeId: string, approveShell: ExternalShell["approve"]): Promise<ExternalShell | undefined> {
      if (!PENGUIN_SHELL_RUNTIMES.has(runtimeId) || policy === "full-access") return undefined;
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
  { interact, approve }: RunApprovals, canEdit: (file: string) => Promise<boolean>): RunOrchestrator {
  const { ctx, plan, slot, send } = run;
  const { settings, host, penguinHome, subagentTranscripts, orchestrators, runtimeMcp } = ctx;
  const { runtime, savedChat, regenerateAt, project, runWorkspace, trusted, runPrefs, config, runSettings, plugins, capabilitiesOf,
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
    policy, workspace: runWorkspace, trusted, signal: run.signal, sessionId: () => slot.sessionId,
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
    penguinShell: async (item, signal, approveDelegate) => {
      const shell = await penguinShellFor(item.id, approveDelegate);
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

// ---- Git ------------------------------------------------------------------------

/** Git for Penguin's own agent, in this run's folder; consequential steps ask through the loop (confirm). */
function createAgentGit({ ctx, plan, slot }: ActiveRun): AgentGit | undefined {
  const { workbenchContext, trustFor, serialGitWrite } = ctx;
  const { project, projectId, runWorkspace } = plan;
  if (!project.workspace) return undefined;
  const gitScope = async (): Promise<GitWriteScope> => {
    const { scope } = await workbenchContext(projectId, false, slot.sessionId);
    const [current, run] = await Promise.all([realpath(scope.workspace).catch(() => scope.workspace), realpath(runWorkspace).catch(() => runWorkspace)]);
    if (current !== run) throw new WorkbenchError(409, "workspace_changed", "This chat's folder changed during the run. Send a new message to continue there.");
    return { ...scope, trusted: await trustFor(scope.workspace) };
  };
  const declined = (what: string) => ({ done: false, note: `The user declined this ${what}. Do not retry it unless they ask.` });
  return {
    async commit(args, { signal, confirm }) {
      const message = typeof args.message === "string" ? args.message.trim() : "";
      if (!message) throw new WorkbenchError(400, "invalid_parameter", "Write a commit message.", { parameter: "message" });
      const paths = args.paths === undefined ? undefined : args.paths;
      const scope = await gitScope();
      const preview = await gitCommitPreview(scope, { paths }, signal);
      if (!preview.stat.files) throw new WorkbenchError(409, "nothing_to_commit", "Nothing to commit: pass the changed files in paths, or stage them first.");
      if (!await confirm?.({ reason: "Commit these changes?", args: { message, branch: preview.branch, files: preview.files, stat: preview.stat } })) {
        return declined("commit");
      }
      return serialGitWrite(scope.workspace, async () => {
        // The user approved these files: refuse when they changed while the card was open.
        const now = await gitCommitPreview(scope, { paths }, signal);
        if (JSON.stringify(now) !== JSON.stringify(preview)) {
          throw new WorkbenchError(409, "preview_changed", "The changes moved while the approval was open. Call git_commit again.");
        }
        if (paths !== undefined) await gitStage(scope, { paths }, signal);
        return gitCommit(scope, { message }, signal);
      });
    },
    async push(_args, { signal, confirm }) {
      const scope = await gitScope();
      const { preview } = await gitPush(scope, {}, signal) as { preview: { remote: string; url: string; branch: string; remoteBranch: string;
        setsUpstream: boolean; sha: string; ahead: number; behind: number; commits: unknown[] } };
      if (!preview.ahead && !preview.setsUpstream) return { pushed: false, note: "The remote already has every commit of this branch." };
      const { sha, ...shown } = preview;
      if (!await confirm?.({ always: true, reason: "Push this branch? This sends your commits to the remote.", args: shown })) return declined("push");
      return serialGitWrite(scope.workspace, () => gitPush(scope, { confirm: true, sha, remote: preview.remote, remoteBranch: preview.remoteBranch }, signal));
    },
    async pullRequest(args, { signal, confirm }) {
      const scope = await gitScope();
      const input = { title: args.title, body: args.body, base: args.base };
      const { preview } = await gitPullRequest(scope, input, signal) as { preview: { via: string; base: string; head: string; sha: string;
        title: string; body: string; needsPush: boolean; commits: number; compareUrl?: string } };
      if (preview.needsPush) throw new WorkbenchError(409, "push_first", "Push this branch first (git_push), then open the pull request.");
      const { sha, needsPush: _needsPush, ...shown } = preview;
      if (!await confirm?.({ always: true, reason: "Open this pull request?", args: shown })) return declined("pull request");
      return serialGitWrite(scope.workspace, () => gitPullRequest(scope,
        { confirm: true, sha, title: preview.title, body: preview.body, base: preview.base, via: preview.via }, signal));
    },
  };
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
    async open(approvals: RunApprovals, { chatSecrets, forms }: RunSecrets, canEdit: (file: string) => Promise<boolean>): Promise<{
      hostTools?: HostToolProvider; orchestratorMcp?: RuntimeOrchestratorMcp }> {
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
          await shell.penguinShellFor(runtime.id, approvals.approve)));
      }
      // Vendor runtimes that reach tools over MCP get a loopback server with a
      // bearer token for this run only; Codex receives dynamic tools instead.
      let orchestratorMcp: RuntimeOrchestratorMcp | undefined;
      if (orchestrator && (runtime.id === "antigravity" || runtime.id === "opencode" || runtime.id === "claude")) {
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
