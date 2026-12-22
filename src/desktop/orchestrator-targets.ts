// Delegation targets of a run's orchestrator (see orchestrator.ts): argument
// validation, the capability listing and the resolution of a delegate_task
// call to one runtime, provider and model. Nothing here starts a delegate.
import { AsyncLocalStorage } from "node:async_hooks";
import { EXTERNAL_RUNTIME_IDS, type ExternalRuntimeId, type RuntimeId, type RuntimeModel } from "../runtime/agent.js";
import type { SubagentDef } from "../subagents/index.js";
import { ORCHESTRATOR_LIMITS, plain } from "./orchestrator-mcp.js";
import type { NativeProvider, OrchestratorOptions } from "./orchestrator.js";

const RUNTIME_LABELS: Record<RuntimeId, string> = {
  penguin: "Penguin", codex: "Codex", antigravity: "Antigravity", opencode: "OpenCode", claude: "Claude Code",
};

export interface DelegateArgs {
  task: string;
  target: { runtime?: RuntimeId; provider?: string; model?: string; effort?: string };
  agent?: string;
  title?: string;
  mode?: "async" | "wait";
}

export interface ResolvedTarget {
  runtime: RuntimeId;
  provider?: string;
  providerLabel?: string;
  model?: string;
  modelName?: string;
  effort?: string;
  agent?: SubagentDef;
}

/** Marks the async context of a running delegate: anything it calls cannot delegate again. */
export const delegateScope = new AsyncLocalStorage<string>();

/** True inside a delegated task's async context. */
export function insideDelegate(): boolean {
  return delegateScope.getStore() !== undefined;
}

const RUNTIME_SET = new Set<string>(["penguin", ...EXTERNAL_RUNTIME_IDS]);

function text(value: unknown, field: string, limit: number, required = false): string | undefined {
  if (value === undefined || value === null) {
    if (required) throw new Error(`delegate_task requires ${field}.`);
    return undefined;
  }
  if (typeof value !== "string") throw new Error(`${field} must be text.`);
  const trimmed = value.trim();
  if (required && !trimmed) throw new Error(`delegate_task requires a non-empty ${field}.`);
  if (Buffer.byteLength(trimmed) > limit) throw new Error(`${field} is too long.`);
  if (field !== "task" && /[\x00-\x1f\x7f]/.test(trimmed)) throw new Error(`${field} must be a single line.`);
  return trimmed || undefined;
}

function onlyKeys(value: Record<string, unknown>, allowed: readonly string[], where: string) {
  const extra = Object.keys(value).filter((key) => !allowed.includes(key));
  if (extra.length) {
    throw new Error(`${where} does not accept ${extra.map((key) => JSON.stringify(key.slice(0, 40))).join(", ")}. ` +
      "Delegates always run with this session's permissions.");
  }
}

export function parseDelegateArgs(raw: Record<string, unknown>): DelegateArgs {
  if (!plain(raw)) throw new Error("delegate_task arguments must be an object.");
  onlyKeys(raw, ["task", "target", "agent", "title", "mode"], "delegate_task");
  if (raw.mode !== undefined && raw.mode !== null && raw.mode !== "async" && raw.mode !== "wait") {
    throw new Error("mode must be async or wait.");
  }
  const task = text(raw.task, "task", ORCHESTRATOR_LIMITS.taskBytes, true)!;
  let target: DelegateArgs["target"] = {};
  if (raw.target !== undefined && raw.target !== null) {
    if (!plain(raw.target)) throw new Error("target must be an object.");
    onlyKeys(raw.target, ["runtime", "provider", "model", "effort"], "target");
    const runtime = text(raw.target.runtime, "target.runtime", 40)?.toLowerCase();
    if (runtime !== undefined && !RUNTIME_SET.has(runtime)) {
      throw new Error(`Unknown runtime ${JSON.stringify(runtime)}. Use one of: ${[...RUNTIME_SET].join(", ")}.`);
    }
    target = {
      ...(runtime ? { runtime: runtime as RuntimeId } : {}),
      ...(text(raw.target.provider, "target.provider", 200) ? { provider: text(raw.target.provider, "target.provider", 200) } : {}),
      ...(text(raw.target.model, "target.model", 200) ? { model: text(raw.target.model, "target.model", 200) } : {}),
      ...(text(raw.target.effort, "target.effort", 40) ? { effort: text(raw.target.effort, "target.effort", 40) } : {}),
    };
  }
  const agent = text(raw.agent, "agent", 80);
  const title = text(raw.title, "title", 400)?.slice(0, ORCHESTRATOR_LIMITS.title);
  return { task, target, ...(agent ? { agent } : {}), ...(title ? { title } : {}),
    ...(raw.mode === "async" || raw.mode === "wait" ? { mode: raw.mode } : {}) };
}

export function taskIdOf(raw: Record<string, unknown>, tool: string, required: boolean): string | undefined {
  if (!plain(raw)) throw new Error(`${tool} arguments must be an object.`);
  onlyKeys(raw, ["taskId"], tool);
  if (raw.taskId === undefined || raw.taskId === null) {
    if (required) throw new Error(`${tool} requires taskId.`);
    return undefined;
  }
  if (typeof raw.taskId !== "string" || !raw.taskId.trim()) throw new Error("taskId must be text.");
  return raw.taskId.trim();
}

/** Group providerModels rows by their Penguin provider. */
export function groupNativeProviders(models: readonly RuntimeModel[], profiles: ReadonlyArray<{ id: string; label: string }> = []): NativeProvider[] {
  const providers = new Map<string, NativeProvider>();
  for (const model of models) {
    const id = model.provider ?? "penguin";
    let entry = providers.get(id);
    if (!entry) {
      entry = { id, label: profiles.find((profile) => profile.id === id)?.label ?? id, models: [] };
      providers.set(id, entry);
    }
    if (!entry.models.some(({ id: existing }) => existing === model.id)) entry.models.push(model);
  }
  return [...providers.values()];
}

const same = (a: string | undefined, b: string | undefined) => Boolean(a && b && a.toLowerCase() === b.toLowerCase());

/** Exact ID first, then a case-insensitive ID or display name. */
function findModels<T extends { id: string; name: string }>(models: readonly T[], wanted: string): T[] {
  const exact = models.filter(({ id }) => id === wanted);
  if (exact.length) return exact;
  return models.filter(({ id, name }) => same(id, wanted) || same(name, wanted));
}

function closeMatches(names: readonly string[], wanted: string, limit = 8): string[] {
  const needle = wanted.toLowerCase();
  const parts = needle.split(/[^a-z0-9.]+/).filter((part) => part.length >= 2);
  const scored = names.map((name) => {
    const lower = name.toLowerCase();
    const score = lower.includes(needle) || needle.includes(lower) ? 3 : parts.filter((part) => lower.includes(part)).length;
    return { name, score };
  }).filter(({ score }) => score > 0).sort((a, b) => b.score - a.score);
  return [...new Set(scored.map(({ name }) => name))].slice(0, limit);
}

function unknownModel(model: string, where: string, names: readonly string[]): Error {
  const close = closeMatches(names, model);
  return new Error(`Model ${JSON.stringify(model)} is not available for ${where}.` +
    (close.length ? ` Close matches: ${close.join(", ")}.` : "") +
    " Call orchestrator_capabilities for the exact model IDs. No other model was used.");
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([promise, new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
    timer.unref?.();
  })]).finally(() => clearTimeout(timer));
}

/** What target resolution uses of its run. */
export interface TargetResolverContext {
  options: OrchestratorOptions;
  /** Aborted once the run's orchestrator is closed. */
  closer: AbortController;
  maxConcurrent: number;
  /** Redacts the run's secrets and `extra`. */
  scrubber(extra: readonly string[]): { scrub(value: string): string };
}

/** The capability listing and target resolution of one run. Model catalogs are read once per run. */
export function createTargetResolver({ options, closer, maxConcurrent, scrubber }: TargetResolverContext) {
  const catalogs = new Map<ExternalRuntimeId, Promise<RuntimeModel[]>>();

  const runtimeLabel = (runtime: RuntimeId) => options.runtimes[runtime as ExternalRuntimeId]?.label ?? RUNTIME_LABELS[runtime];

  function catalog(runtime: ExternalRuntimeId): Promise<RuntimeModel[]> {
    let pending = catalogs.get(runtime);
    if (!pending) {
      const adapter = options.runtimes[runtime]!;
      pending = (options.catalog ? options.catalog(adapter) : adapter.models(options.workspace));
      pending.catch(() => catalogs.delete(runtime));
      catalogs.set(runtime, pending);
    }
    return pending;
  }

  async function installed(runtime: ExternalRuntimeId) {
    const adapter = options.runtimes[runtime];
    if (!adapter) return false;
    return options.installed ? options.installed(adapter).catch(() => false) : true;
  }

  function modelRow(model: RuntimeModel) {
    return { id: model.id, ...(model.name && model.name !== model.id ? { name: model.name } : {}),
      ...(model.efforts.length ? { efforts: model.efforts } : {}), ...(model.defaultModel ? { default: true } : {}) };
  }

  function boundedModels(models: readonly RuntimeModel[]) {
    const rows = models.slice(0, ORCHESTRATOR_LIMITS.modelsPerTarget).map(modelRow);
    return { models: rows, modelCount: models.length,
      ...(models.length > rows.length ? { truncated: true, note: "Use search to narrow the list." } : {}) };
  }

  async function capabilities(raw: Record<string, unknown>) {
    if (insideDelegate()) throw new Error("Delegated tasks cannot inspect delegation targets.");
    if (closer.signal.aborted || options.signal.aborted) throw new Error("The run has stopped.");
    if (!plain(raw)) throw new Error("orchestrator_capabilities arguments must be an object.");
    onlyKeys(raw, ["search"], "orchestrator_capabilities");
    const search = text(raw.search, "search", ORCHESTRATOR_LIMITS.search)?.toLowerCase();
    const hit = (...values: Array<string | undefined>) => !search || values.some((value) => value?.toLowerCase().includes(search));
    const targets: Array<Record<string, unknown>> = [];

    const nativeLabel = RUNTIME_LABELS.penguin;
    const nativeHit = hit("penguin", nativeLabel);
    const providers = (await options.nativeProviders().catch(() => [])).flatMap((provider) => {
      const providerHit = nativeHit || hit(provider.id, provider.label);
      const models = providerHit ? provider.models : provider.models.filter((model) => hit(model.id, model.name));
      return models.length ? [{ provider: provider.id, providerLabel: provider.label, ...boundedModels(models) }] : [];
    });
    const agents = options.agents.filter(({ name, description }) => nativeHit || hit(name, description))
      .map(({ name, description }) => ({ name, description: description.slice(0, 200) }));
    if (providers.length || agents.length || nativeHit) {
      targets.push({ runtime: "penguin", label: nativeLabel, available: providers.length > 0 || nativeHit,
        providers, agents, note: "Use target.provider with a provider ID or name. agent applies to Penguin targets only." });
    }

    const timeout = options.catalogTimeoutMs ?? ORCHESTRATOR_LIMITS.catalogTimeoutMs;
    const external = await Promise.all(EXTERNAL_RUNTIME_IDS.filter((id) => options.runtimes[id]).map(async (id) => {
      const label = runtimeLabel(id);
      const runtimeHit = hit(id, label);
      if (!await installed(id)) return runtimeHit ? { runtime: id, label, available: false, reason: `${label} is not installed.` } : undefined;
      try {
        const models = await withTimeout(catalog(id), timeout, `${label} did not list its models within ${Math.round(timeout / 1000)} seconds.`);
        const visible = runtimeHit ? models : models.filter((model) => hit(model.id, model.name, model.provider));
        if (!visible.length && !runtimeHit) return undefined;
        return { runtime: id, label, available: true, ...boundedModels(visible) };
      } catch (error) {
        if (!runtimeHit) return undefined;
        const reason = scrubber([]).scrub(error instanceof Error ? error.message : String(error)).replace(/[\x00-\x1f]+/g, " ").slice(0, 300);
        return { runtime: id, label, available: false, reason: reason || `${label} is unavailable.` };
      }
    }));
    for (const entry of external) if (entry) targets.push(entry);
    return {
      current: { runtime: options.parent.runtime, ...(options.parent.provider ? { provider: options.parent.provider } : {}),
        ...(options.parent.model ? { model: options.parent.model } : {}) },
      policy: options.policy, maxConcurrent,
      ...(search ? { search } : {}),
      targets,
    };
  }

  async function resolveNative(args: DelegateArgs, parentDefault: boolean): Promise<ResolvedTarget> {
    const { target } = args;
    const providers = await options.nativeProviders();
    let pool = providers;
    if (target.provider) {
      const exact = providers.filter(({ id }) => id === target.provider);
      pool = exact.length ? exact : providers.filter(({ id, label }) => same(id, target.provider) || same(label, target.provider));
      if (pool.length !== 1) {
        throw new Error(`${pool.length ? "Several" : "No"} Penguin providers match ${JSON.stringify(target.provider)}. Available: ` +
          `${providers.map(({ id, label }) => label === id ? id : `${label} (${id})`).join(", ") || "none"}.`);
      }
    }
    const candidates = pool.flatMap((provider) => provider.models.map((model) => ({ provider, model, id: model.id, name: model.name })));
    let chosen: (typeof candidates)[number] | undefined;
    const parentIsNative = options.parent.runtime === "penguin";
    if (target.model) {
      const matches = findModels(candidates, target.model);
      if (matches.length > 1) {
        throw new Error(`Several Penguin providers offer ${JSON.stringify(target.model)}: ` +
          `${matches.map(({ provider, id }) => `${provider.label}/${id}`).join(", ")}. Add target.provider.`);
      }
      chosen = matches[0];
      if (!chosen) {
        // The lead's own native model may come from configuration rather than a saved profile.
        if (parentIsNative && target.model === options.parent.model && (!target.provider || same(target.provider, options.parent.provider))) {
          return { runtime: "penguin", provider: options.parent.provider, providerLabel: options.parent.provider, model: target.model,
            effort: target.effort ?? options.parent.effort };
        }
        throw unknownModel(target.model, target.provider ? `Penguin provider ${target.provider}` : "Penguin",
          candidates.map(({ provider, id }) => `${provider.id}/${id}`));
      }
    } else {
      const parentChoice = parentIsNative && options.parent.model
        ? candidates.find(({ provider, id }) => provider.id === options.parent.provider && id === options.parent.model) : undefined;
      if (!parentChoice && parentIsNative && options.parent.model && (parentDefault || (!target.provider && !pool.length))) {
        // The lead's own model, even when it comes from configuration rather than a saved profile.
        return { runtime: "penguin", provider: options.parent.provider, providerLabel: options.parent.provider,
          model: options.parent.model, ...(target.effort ?? options.parent.effort ? { effort: target.effort ?? options.parent.effort } : {}) };
      }
      chosen = parentChoice ?? candidates.find(({ model }) => model.defaultModel) ?? candidates[0];
      if (!chosen) throw new Error("No Penguin API provider is configured. Add one in Settings or choose another runtime.");
    }
    const sameAsParent = parentIsNative && chosen.provider.id === options.parent.provider && chosen.id === options.parent.model;
    const effort = target.effort ?? (sameAsParent ? options.parent.effort : undefined);
    if (target.effort && target.effort !== "default" && !chosen.model.efforts.includes(target.effort)) {
      throw new Error(`${chosen.provider.label}/${chosen.id} does not offer reasoning level ${JSON.stringify(target.effort)}.` +
        (chosen.model.efforts.length ? ` Available: ${chosen.model.efforts.join(", ")}.` : " It does not advertise reasoning levels."));
    }
    return { runtime: "penguin", provider: chosen.provider.id, providerLabel: chosen.provider.label, model: chosen.id,
      modelName: chosen.name, ...(effort ? { effort } : {}) };
  }

  async function resolveExternal(runtime: ExternalRuntimeId, args: DelegateArgs, parentDefault: boolean): Promise<ResolvedTarget> {
    const { target } = args;
    const label = runtimeLabel(runtime);
    if (!options.runtimes[runtime] || !await installed(runtime)) throw new Error(`${label} is not installed or not available here.`);
    if (parentDefault) {
      return { runtime, model: options.parent.model, ...(options.parent.effort ? { effort: options.parent.effort } : {}) };
    }
    const providerFilter = target.provider && !same(target.provider, runtime) && !same(target.provider, label) ? target.provider : undefined;
    let models: RuntimeModel[] | undefined;
    try { models = await catalog(runtime); }
    catch {
      // The catalog is only a check: an explicit model is passed on unchanged and the runtime validates it.
      if (target.model) return { runtime, model: target.model, ...(target.effort ? { effort: target.effort } : {}) };
      if (providerFilter) throw new Error(`${label} could not list its models, so provider ${JSON.stringify(providerFilter)} cannot be checked.`);
      const sameRuntime = options.parent.runtime === runtime;
      return { runtime, ...(sameRuntime && options.parent.model ? { model: options.parent.model } : {}),
        ...(target.effort ? { effort: target.effort } : {}) };
    }
    const scoped = providerFilter ? models.filter((model) => same(model.provider, providerFilter) ||
      model.id.toLowerCase().startsWith(`${providerFilter.toLowerCase()}/`) ||
      model.name.toLowerCase().startsWith(`${providerFilter.toLowerCase()} /`)) : models;
    if (providerFilter && !scoped.length) {
      throw new Error(`${label} lists no models from provider ${JSON.stringify(providerFilter)}. Call orchestrator_capabilities with search.`);
    }
    let chosen: RuntimeModel | undefined;
    if (target.model) {
      const matches = findModels(scoped, target.model);
      if (matches.length > 1) {
        throw new Error(`Several ${label} models match ${JSON.stringify(target.model)}: ${matches.map(({ id }) => id).join(", ")}. Use the exact model ID.`);
      }
      chosen = matches[0];
      if (!chosen) throw unknownModel(target.model, label, scoped.map(({ id }) => id));
    } else {
      const parentModel = options.parent.runtime === runtime ? options.parent.model : undefined;
      chosen = (parentModel ? scoped.find(({ id }) => id === parentModel) : undefined) ??
        (providerFilter ? scoped[0] : scoped.find(({ defaultModel }) => defaultModel));
    }
    const sameAsParent = options.parent.runtime === runtime && chosen?.id === options.parent.model;
    const effort = target.effort ?? (sameAsParent ? options.parent.effort : undefined);
    if (chosen && target.effort && target.effort !== "default" && chosen.efforts.length && !chosen.efforts.includes(target.effort)) {
      throw new Error(`${label} model ${chosen.id} does not offer reasoning level ${JSON.stringify(target.effort)}. ` +
        `Available: ${chosen.efforts.join(", ")}.`);
    }
    return { runtime, ...(chosen ? { model: chosen.id, modelName: chosen.name } : {}), ...(effort ? { effort } : {}) };
  }

  /** Find the one target offering a model when only the model was named. */
  async function resolveByModel(args: DelegateArgs): Promise<ResolvedTarget> {
    const model = args.target.model!;
    const found: Array<{ runtime: RuntimeId; label: string; id: string }> = [];
    const names: string[] = [];
    for (const provider of await options.nativeProviders().catch(() => [])) {
      for (const match of findModels(provider.models, model)) found.push({ runtime: "penguin", label: `penguin/${provider.id}`, id: match.id });
      names.push(...provider.models.map(({ id }) => `penguin/${provider.id}/${id}`));
    }
    const timeout = options.catalogTimeoutMs ?? ORCHESTRATOR_LIMITS.catalogTimeoutMs;
    await Promise.all(EXTERNAL_RUNTIME_IDS.filter((id) => options.runtimes[id]).map(async (id) => {
      if (!await installed(id)) return;
      try {
        const models = await withTimeout(catalog(id), timeout, "timeout");
        for (const match of findModels(models, model)) found.push({ runtime: id, label: id, id: match.id });
        names.push(...models.map(({ id: modelId }) => `${id}/${modelId}`));
      } catch { /* An unavailable runtime cannot offer the model. */ }
    }));
    const runtimes = new Set(found.map(({ runtime }) => runtime));
    if (!found.length) throw unknownModel(model, "any available runtime", names);
    if (runtimes.size > 1 || (found.length > 1 && !runtimes.has("penguin"))) {
      throw new Error(`Model ${JSON.stringify(model)} is offered by several targets: ` +
        `${found.map(({ label, id }) => `${label}/${id}`).join(", ")}. Add target.runtime (and target.provider).`);
    }
    const [{ runtime }] = found;
    return runtime === "penguin" ? resolveNative(args, false) : resolveExternal(runtime as ExternalRuntimeId, args, false);
  }

  async function resolveTarget(args: DelegateArgs): Promise<ResolvedTarget> {
    const { target } = args;
    let resolved: ResolvedTarget;
    const named = Boolean(target.runtime || target.provider || target.model);
    if (!named && args.agent) resolved = await resolveNative(args, options.parent.runtime === "penguin");
    else if (!named) {
      resolved = options.parent.runtime === "penguin" ? await resolveNative(args, true)
        : await resolveExternal(options.parent.runtime as ExternalRuntimeId, { ...args, target: { effort: target.effort } }, !target.effort);
    } else if (target.runtime === "penguin") resolved = await resolveNative(args, false);
    else if (target.runtime) resolved = await resolveExternal(target.runtime as ExternalRuntimeId, args, false);
    else if (target.provider) {
      const runtime = EXTERNAL_RUNTIME_IDS.find((id) => options.runtimes[id] && (same(target.provider, id) || same(target.provider, runtimeLabel(id))));
      if (runtime) resolved = await resolveExternal(runtime, { ...args, target: { ...target, provider: undefined } }, false);
      else {
        const providers = await options.nativeProviders().catch(() => []);
        if (!providers.some(({ id, label }) => same(id, target.provider) || same(label, target.provider))) {
          throw new Error(`Unknown provider ${JSON.stringify(target.provider)}. Penguin providers: ` +
            `${providers.map(({ id, label }) => label === id ? id : `${label} (${id})`).join(", ") || "none"}; runtimes: ` +
            `${EXTERNAL_RUNTIME_IDS.filter((id) => options.runtimes[id]).join(", ")}.`);
        }
        resolved = await resolveNative(args, false);
      }
    } else resolved = await resolveByModel(args);
    if (args.agent) {
      if (resolved.runtime !== "penguin") throw new Error("agent applies only to Penguin targets. Put the role in task instead.");
      const agent = options.agents.find(({ name }) => name === args.agent);
      if (!agent) {
        throw new Error(`Unknown helper agent ${JSON.stringify(args.agent)}. Available: ${options.agents.map(({ name }) => name).join(", ") || "none"}.`);
      }
      resolved.agent = agent;
    }
    return resolved;
  }

  return { runtimeLabel, capabilities, resolveTarget };
}
