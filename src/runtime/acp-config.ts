import path from "node:path";
import { VERSION } from "../version.js";
import type { RuntimeConfiguration, RuntimeModel, RuntimePolicy, RuntimeSelection, RuntimeTurn } from "./agent.js";
import { ORCHESTRATOR_MCP_NAME } from "./orchestrator-tools.js";
import { array, object, runtimeExecutable, runtimeRpc, string, type RuntimeEnvironment } from "./rpc.js";
import { isInside } from "../util/pathContainment.js";

/** Whether a path reported by a runtime is `root` or inside it. Anything but an absolute path is refused. */
export function inside(root: string, file: string) {
  return path.isAbsolute(file) && isInside(root, file);
}

/** The select option of one category in an ACP `configOptions` list. */
export function configOption(options: unknown, category: string) {
  const option = array(options).map(object).find((item) => item.category === category && item.type === "select");
  const id = string(option?.id);
  const current = string(option?.currentValue);
  const choices = new Map<string, { id: string; name: string }>();
  const items = array(option?.options).map(object).flatMap((item) => item.group ? array(item.options).map(object) : [item]);
  for (const item of items.slice(0, category === "model" ? 200 : 16)) {
    const value = string(item.value);
    if (value && value.length <= 200) choices.set(value, { id: value, name: (string(item.name) || value).slice(0, 80) });
  }
  return { id, current, choices: [...choices.values()] };
}

/**
 * Session settings from `configOptions`. A "default" reasoning choice is the
 * picker's own Automatic entry, so it is not listed as an effort.
 */
export function acpConfiguration(options: unknown, model?: string): RuntimeConfiguration {
  const models = configOption(options, "model");
  const efforts = configOption(options, "thought_level");
  const effort = efforts.current && efforts.current !== "default" ? efforts.current : undefined;
  return { model: models.current || model, effort, models: models.choices,
    efforts: efforts.choices.filter(({ id }) => id !== "default") };
}

/**
 * Runtime models from the catalog and, for an open chat, its saved session
 * configuration: the session's current model is the default and keeps its
 * advertised efforts. ACP only lists efforts for the current model, so other
 * models report none (pick "default").
 */
export function acpModels(catalog: RuntimeConfiguration | undefined, session?: RuntimeConfiguration): RuntimeModel[] {
  const current = session?.model ?? catalog?.model;
  const models = new Map<string, { id: string; name: string }>();
  for (const model of [...(catalog?.models ?? []), ...(session?.models ?? [])]) if (!models.has(model.id)) models.set(model.id, model);
  const effortsFor = (id: string) => session?.model === id ? session
    : catalog?.model === id && !session?.model ? catalog : undefined;
  return [...models.values()].map((model) => {
    const source = effortsFor(model.id);
    const efforts = source?.efforts.map(({ id }) => id).filter((id) => id !== "default") ?? [];
    return { id: model.id, name: model.name, defaultModel: model.id === current, efforts,
      defaultEffort: source?.effort && efforts.includes(source.effort) ? source.effort : undefined };
  });
}

/** Tool kinds a Read Only session may run (ACP `ToolKind`). */
export const ACP_READ_KINDS: ReadonlySet<string> = new Set(["read", "search", "think", "fetch"]);
/** Kinds that change files and therefore must name every location they touch. */
export const LOCATED_KINDS = new Set(["edit", "delete", "move"]);

export interface AcpProfile {
  id: "antigravity" | "opencode" | "muse";
  label: string;
  command: string;
  /** Install directories searched after PATH and ~/.local/bin. */
  searchDirectories?: readonly string[];
  environment: RuntimeEnvironment;
  /** Shown when the CLI is not installed. */
  missing: string;
  /** Shown when the runtime reports missing authentication. */
  signIn: string;
  args(policy: RuntimePolicy, options?: { penguinShell?: boolean; trusted?: boolean; selection?: RuntimeSelection }): string[];
  /** Startup arguments select effort when the session has no thought_level option. */
  effortViaArgs?: boolean;
  validateEffort?(model: string | undefined, effort: string): boolean;
  probeArgs: string[];
  /**
   * Explicit variables for the spawned process (undefined removes an inherited key).
   * `penguinShell`: the turn runs commands through Penguin's sandboxed shell tool,
   * so the agent's own shell should be turned off.
   */
  env?(policy: RuntimePolicy, options?: { penguinShell?: boolean; trusted?: boolean }): Record<string, string | undefined> | undefined;
  /** Vendor `_meta` sent in `clientCapabilities` (never `fs` or `terminal`). */
  clientMeta?: Record<string, unknown>;
  /** The session mode to select for a policy, when the session advertises it. */
  mode?(policy: RuntimePolicy): string | undefined;
  /** Refuse to prompt unless the session advertises and confirms the requested mode. */
  requireMode?: boolean;
  /**
   * Restricted policies: whether a permitted, in-scope operation of this kind
   * is allowed without asking. Anything else needs an explicit `turn.approve`.
   */
  autoAllow?(policy: RuntimePolicy, kind: string): boolean;
  /** Whether an RPC failure means the user must sign in. */
  authError(error: unknown): boolean;
  /** Vendor notification carrying a child (subagent) session's updates. */
  childUpdates?: string;
  /**
   * How long a turn that ended with background child sessions still running
   * waits for them before reporting them as failed (default five minutes when
   * `childUpdates` is set).
   */
  childWaitTimeoutMs?: number;
  /** Delete the throwaway catalog session after closing it, when the agent advertises `session/delete`. */
  deleteProbeSession?: boolean;
  probe: { timeoutMs: number; cacheMs: number; maxEntries: number };
}

export type Rpc = ReturnType<typeof runtimeRpc>;

export async function connect(profile: AcpProfile, cwd: string, policy: RuntimePolicy, args: string[], penguinShell = false, trusted = false) {
  const command = await runtimeExecutable(profile.command, profile.searchDirectories);
  if (!command) throw new Error(profile.missing);
  return runtimeRpc({ command, args, cwd, acp: true, environment: profile.environment, env: profile.env?.(policy, { penguinShell, trusted }) });
}

/** Whether the turn's orchestrator server offers Penguin's sandboxed shell (never under Full Access). */
export function acpPenguinShell(turn: Pick<RuntimeTurn, "policy" | "orchestratorMcp">): boolean {
  return turn.policy !== "full-access" && turn.orchestratorMcp?.name === ORCHESTRATOR_MCP_NAME &&
    turn.orchestratorMcp.toolNames.includes("shell");
}

export async function initialize(profile: AcpProfile, rpc: Rpc, timeout?: number) {
  const initialized = await rpc.request("initialize", {
    protocolVersion: 1,
    clientCapabilities: profile.clientMeta ? { _meta: profile.clientMeta } : {},
    clientInfo: { name: "code-penguin", version: VERSION },
  }, timeout);
  if (initialized.protocolVersion !== 1) throw new Error(`This ${profile.label} CLI uses an unsupported ACP version.`);
  return object(initialized.agentCapabilities);
}

/**
 * Model catalog: a disposable ACP session (initialize, `session/new` with no
 * MCP servers, read `configOptions`, `session/close`) that never sends a
 * prompt. Cached briefly per workspace; concurrent requests share one probe;
 * failures are never cached.
 */
export function acpCatalog(profile: AcpProfile) {
  const cache = new Map<string, { at: number; configuration: RuntimeConfiguration }>();
  const probes = new Map<string, Promise<RuntimeConfiguration>>();
  async function probe(cwd: string): Promise<RuntimeConfiguration> {
    // The probe never prompts, but keeps the most restrictive process settings anyway.
    const rpc = await connect(profile, cwd, "read-only", profile.probeArgs);
    rpc.requests(async (method) => method === "session/request_permission" ? { outcome: { outcome: "cancelled" } } : undefined);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => { reject(new Error(`${profile.label} did not list its models in time.`)); rpc.stop(); },
        profile.probe.timeoutMs);
      timer.unref();
    });
    let sessionId = "";
    let canClose = false;
    let canDelete = false;
    try {
      return await Promise.race([deadline, (async () => {
        const capabilities = await initialize(profile, rpc, profile.probe.timeoutMs);
        canClose = Boolean(object(capabilities.sessionCapabilities).close);
        canDelete = profile.deleteProbeSession === true && Boolean(object(capabilities.sessionCapabilities).delete);
        const opened = await rpc.request("session/new", { cwd, mcpServers: [] }, profile.probe.timeoutMs);
        sessionId = string(opened.sessionId);
        return acpConfiguration(opened.configOptions, string(object(opened.models).currentModelId) || undefined);
      })()]);
    } catch (error) {
      if (profile.authError(error)) throw new Error(profile.signIn);
      throw error;
    } finally {
      clearTimeout(timer);
      if (canClose && sessionId) await rpc.request("session/close", { sessionId }, 2500).catch(() => undefined);
      // The probe session never held a conversation; keep it out of the user's session list.
      if (canDelete && sessionId) await rpc.request("session/delete", { sessionId }, 2500).catch(() => undefined);
      rpc.stop();
    }
  }
  async function configuration(cwd: string): Promise<RuntimeConfiguration> {
    const cached = cache.get(cwd);
    if (cached && Date.now() - cached.at < profile.probe.cacheMs) return cached.configuration;
    let pending = probes.get(cwd);
    if (!pending) {
      pending = probe(cwd).then((result) => {
        cache.delete(cwd);
        cache.set(cwd, { at: Date.now(), configuration: result });
        while (cache.size > profile.probe.maxEntries) cache.delete(cache.keys().next().value!);
        return result;
      }).finally(() => probes.delete(cwd));
      probes.set(cwd, pending);
    }
    return pending;
  }
  return {
    configuration,
    /** Catalog models merged with an open chat's session configuration. */
    async models(cwd: string, session?: RuntimeConfiguration): Promise<RuntimeModel[]> {
      let catalog: RuntimeConfiguration | undefined;
      try { catalog = await configuration(cwd); }
      catch (error) {
        // An open chat still has the choices its session advertised.
        if (session?.models.length) return acpModels(undefined, session);
        throw error;
      }
      return acpModels(catalog, session);
    },
    reset() { cache.clear(); probes.clear(); },
  };
}
