// PENGUIN: What one run works with: the policy objects that guard its tools, its provider, the tools it may call, and the
// system prompt built from instruction files, rules, skills and the repository map.
//
// There is one context per run. Only its own functions replace the tools, the rules and the system message; the other parts of
// the loop read them through the context, so they always see the current ones.
import { BROWSER_PLAN_TOOLS } from "../browser/agent.js";
import { buildRepoMap, defaultRepoMapCache, identifiersFromText } from "../context/repomap.js";
import { loadRules, pathScopeMatches, selectRules, touchedPaths, workspaceRelative, type InstructionRule } from "../context/rules.js";
import { HookManager } from "../hooks/manager.js";
import { PROVIDER_REGISTRY, resolveProvider, type ChatMessage, type LlmProvider, type ProviderToolSpec } from "../llm/provider.js";
import "../llm/registry.js";
import { MemoryFileManager } from "../memory/filesystem.js";
import { PermissionEngine } from "../permissions/engine.js";
import { PlanMode } from "../plan/index.js";
import { buildPromptLayers, promptMessages } from "../runtime/prompt.js";
import { SandboxManager } from "../sandbox/manager.js";
import { noopTelemetry } from "../telemetry/otel.js";
import { UsageAttributor, type CapabilityKind } from "../usage/attribution.js";
import { CHANGE_TOOLS } from "./changes.js";
import type { AgentLoopOptions } from "./loop-types.js";
import { EDIT_TOOLS, emit, prepareTools } from "./tool-runner.js";

/** The run as its other parts see it. */
export type LoopContext = Awaited<ReturnType<typeof createLoopContext>>;

export async function createLoopContext(opts: AgentLoopOptions, history: ChatMessage[]) {
  const workspace = opts.workspace;
  const permissionMode = opts.permissionMode ?? "default";
  const permissions = opts.permissionEngine ?? new PermissionEngine();
  const sandbox = opts.sandboxManager ?? new SandboxManager("workspace-write", [], workspace);
  const env = { ...process.env, ...(opts.env ?? {}) };
  const hooks = opts.hookManager ?? new HookManager({ workspace, sandbox, env: sandbox.sanitizeEnv(env) });
  const memory = opts.memoryManager ?? new MemoryFileManager(opts.memoryDirectory);
  const plan = new PlanMode();

  const readProject = opts.projectContext?.loadInstructionFiles !== false;
  const readUser = opts.loadUserInstructionFiles !== false;
  const isDenied = (file: string) => sandbox.isToolPathDenied(file);
  const loadRuleSet = () => opts.rules === false ? Promise.resolve([] as InstructionRule[])
    : loadRules({ workspace, penguinHome: opts.penguinHome, readProject, isPathDenied: isDenied }).catch(() => [] as InstructionRule[]);
  let rules = await loadRuleSet();
  // Oldest first: when a limit is reached, the instructions of the newest paths stay.
  const activePaths = new Set<string>();
  for (const file of [...(opts.activePaths ?? []), ...(opts.attachments ?? []).map((source) => source.path)]) {
    const relative = workspaceRelative(workspace, file);
    if (relative) activePaths.add(relative);
  }
  // Instruction files of the folders the run works in join the prompt as those folders become active.
  const loadFiles = () => memory.loadPromptFiles(workspace, opts.penguinHome, readProject, readUser, [...activePaths], isDenied);
  const folderOf = (file: string) => file.slice(0, Math.max(0, file.lastIndexOf("/")));
  const instructionFolders = new Set([...activePaths].map(folderOf));
  let files = await loadFiles();
  const repoMapCache = opts.repoMap?.cache ?? defaultRepoMapCache;
  const renderRepoMap = async () => {
    if (!opts.repoMap) return "";
    try {
      const map = await buildRepoMap({
        workspace, tokenBudget: opts.repoMap.tokenBudget, exclude: opts.repoMap.exclude, cache: repoMapCache,
        isPathDenied: isDenied, focusPaths: [...activePaths], mentionedIdentifiers: identifiersFromText(opts.prompt), signal: opts.signal,
      });
      return map.text;
    } catch {
      // The map is an optimization; failing to build it never blocks a run.
      return "";
    }
  };
  let repoMapText = await renderRepoMap();
  const telemetry = opts.telemetry ?? noopTelemetry;
  const runtimeId = opts.runtimeId ?? "penguin";
  const attributor = new UsageAttributor(runtimeId, opts.attributionOrigins);
  const provider = await resolveLoopProvider(opts, env);
  const availableTools = async () => {
    const allTools = (await prepareTools(opts, sandbox))
      .filter(({ spec }) => spec.name !== "loadRule" || rules.some((rule) => rule.activation === "agent"));
    const tools =
      permissionMode === "plan"
        ? allTools.filter(({ spec, source }) => (source === "host" && !EDIT_TOOLS.has(spec.name)) || (source === "browser" ? BROWSER_PLAN_TOOLS.has(spec.name) : plan.isAllowed(spec.name, "plan")))
        // A read-only sandbox can still run read-only shell commands, but there
        // is no reason to advertise mutation tools that are guaranteed to fail.
        : sandbox.getMode() === "read-only"
          ? allTools.filter(({ spec }) => !EDIT_TOOLS.has(spec.name))
          : allTools;
    const toolSpecs: ProviderToolSpec[] = tools.map(({ spec }) => ({
      name: spec.name,
      description: spec.description,
      inputSchema: spec.inputSchema,
    }));
    return { tools, toolSpecs };
  };
  let { tools, toolSpecs } = await availableTools();
  let selectedRules = selectRules(rules, activePaths, opts.manualRules);
  let hookContext: string | undefined;
  const systemMessage = () => {
    selectedRules = selectRules(rules, activePaths, opts.manualRules);
    return promptMessages(buildPromptLayers({
      workspace, permission: permissionMode,
      isolation: sandbox.getMode() === "off"
        ? "Shells run on the host by explicit configuration."
        : `Bubblewrap required for shell tools. Project mount /workspace (${sandbox.getMode()}). Shell network: ${sandbox.network}. Setup failure blocks shell execution.`,
      tools: toolSpecs.map(({ name }) => name), request: opts.prompt, history: history.length > 0, goal: opts.goal,
      role: opts.systemPrompt, agent: opts.agentSettings, project: opts.projectContext,
      projectFiles: files.project, userFiles: files.user, memoryDirectory: opts.memoryDirectory,
      sources: opts.sources, skills: opts.skills, selectedSkill: opts.selectedSkill,
      rules: selectedRules, activePaths: [...activePaths].sort(), repoMap: repoMapText, hookContext,
    }));
  };
  const messages: ChatMessage[] = [systemMessage(), ...history];
  /** Rebuild the system prompt in place; returns true when its content changed. */
  const refreshSystem = (): boolean => {
    const next = systemMessage();
    if (next.content === messages[0].content) return false;
    messages[0] = next;
    return true;
  };
  /** Add the text of session_start hooks to the system prompt. */
  const addHookContext = (text: string) => {
    hookContext = text;
    refreshSystem();
  };
  /** Look the tools up again: MCP servers may come and go between model turns. This alone does not rebuild the system prompt. */
  const refreshTools = async () => { ({ tools, toolSpecs } = await availableTools()); };
  /** Rule IDs that are inline in the system prompt. */
  const activeRules = () => selectedRules.inline.map((rule) => rule.id);
  /** Instructions injected into the prompt, for usage attribution. */
  const injectedInstructions = () => {
    const items: Array<{ kind: CapabilityKind; id: string; chars: number }> = [];
    for (const rule of selectedRules.inline) items.push({ kind: "rule", id: rule.id, chars: rule.body.length });
    for (const rule of selectedRules.requestable) items.push({ kind: "rule", id: rule.id, chars: rule.description.length + 16 });
    for (const skill of opts.skills ?? []) {
      if (skill.id !== opts.selectedSkill && !pathScopeMatches(skill.paths, activePaths)) continue;
      if (!skill.sourcePath || skill.id === opts.selectedSkill) items.push({ kind: "skill", id: skill.id, chars: skill.instructions.length });
      else if (skill.allowImplicit) items.push({ kind: "skill", id: skill.id, chars: (skill.description ?? "").length + 64 });
    }
    return items;
  };
  /** Re-establish invariants from their current sources (after compaction). */
  const reloadInvariants = async (): Promise<string[]> => {
    files = await loadFiles();
    rules = await loadRuleSet();
    repoMapText = await renderRepoMap();
    await refreshTools();
    refreshSystem();
    return [...Object.keys(files.project).map((name) => `project:${name}`), ...Object.keys(files.user).map((name) => `user:${name}`),
      ...activeRules().map((id) => `rule:${id}`), ...(opts.skills?.length ? ["skills"] : []), ...(repoMapText ? ["repo-map"] : [])];
  };
  /**
   * Note the paths a built-in tool worked on. Their folders' instruction files and matching rules join the system prompt and
   * stay: taking them out again would change the start of every later request, which providers then cannot reuse.
   */
  const activatePaths = async (tool: string, args: Record<string, unknown>) => {
    const touched = touchedPaths(tool, args, workspace);
    if (CHANGE_TOOLS.has(tool) && touched.length) repoMapCache.invalidate(workspace, touched);
    // Known paths matter again only while something was left out: it returns when its files are touched.
    let changed = touched.length > 0 && (files.omitted || selectedRules.omitted.length > 0);
    for (const file of touched) {
      if (!activePaths.delete(file)) changed = true;
      activePaths.add(file);
    }
    if (!changed) return;
    const folders = touched.map(folderOf).filter((folder) => files.omitted || !instructionFolders.has(folder));
    if (folders.length && readProject) {
      for (const folder of folders) instructionFolders.add(folder);
      files = await loadFiles();
    }
    const before = new Set(activeRules());
    if (!refreshSystem()) return;
    const activated = activeRules().filter((id) => !before.has(id));
    if (activated.length) {
      await emit(opts.ui, { type: "context", data: { kind: "rules_activated", rules: activated, message: `Rules activated: ${activated.join(", ")}` } });
    }
  };
  return {
    opts, workspace, permissionMode, permissions, sandbox, env, hooks, memory, plan, telemetry, runtimeId, attributor, provider,
    /** The conversation: the system prompt first, then every other message. Edited in place. */
    messages,
    get tools() { return tools; },
    get toolSpecs() { return toolSpecs; },
    get rules() { return rules; },
    activePaths: () => [...activePaths],
    addHookContext, refreshTools, activeRules, injectedInstructions, reloadInvariants, activatePaths,
  };
}

async function resolveLoopProvider(
  opts: AgentLoopOptions,
  env: NodeJS.ProcessEnv,
): Promise<LlmProvider> {
  if (opts.provider) {
    if (!opts.provider.id) throw new Error("Injected provider has no id");
    return opts.provider;
  }
  const providerName = opts.providerName ?? "openai-compatible";
  if (!PROVIDER_REGISTRY[providerName]) {
    throw new Error(
      `Provider not found: ${providerName}. Available: ${Object.keys(PROVIDER_REGISTRY).join(", ")}`,
    );
  }
  // Resolve validates aliases; factories read env at call time.
  const resolved = await resolveProvider({ provider: providerName, name: opts.model }, env);
  return resolved.provider;
}
