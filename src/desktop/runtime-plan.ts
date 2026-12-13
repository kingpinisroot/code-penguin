import type { PenguinConfig } from "../config/index.js";
import type { AgentRuntime, RuntimeModel, RuntimePolicy, RuntimeSelection } from "../runtime/agent.js";
import type { ChatSettings, Session } from "../sessions/index.js";
import type { SourceReference } from "../sources.js";
import { ApplicationProviders } from "../application/providers.js";
import { PROVIDER_ALIASES } from "../llm/registry.js";
import { defaultModelFor } from "../llm/provider.js";
import { desktopModelName } from "../llm/model-names.js";
import { isReasoningMode, reasoningStatus } from "../llm/reasoning.js";
import type { ProviderTarget } from "../llm/routing.js";
import { resolveAllowedToolPath } from "../tools/fsutil.js";
import { createRuntimeSandbox, DEFAULT_DENY_PATHS } from "../sandbox/manager.js";
import type { DesktopPreferences } from "./server.js";
import { desktopReasoningOptions, desktopReasoningSource, desktopTarget, profileAdapter } from "./providers.js";
import { derivePermissionPreset, isApprovalMode, isPermissionPreset, isShellMode, resolvePermissionPreset,
  type ApprovalMode, type PermissionPreset, type ShellMode } from "./permissions.js";
import { RequestError, record } from "./request.js";

const options = ["provider", "model", "base-url", "permission-mode", "sandbox", "max-turns", "auto-continue"] as const;

export function desktopFallbacks(prefs: DesktopPreferences, primary: ProviderTarget | undefined, key?: (id: string) => Promise<string | undefined>) {
  if (!prefs.defaults?.fallbacks) return undefined;
  return prefs.defaults.fallbacks.flatMap(({ provider, model }) => {
    const profile = prefs.providers?.find((item) => item.id === provider && item.models.includes(model));
    if (!profile || (primary?.profileId === provider && primary.model === model)) return [];
    return [desktopTarget(profile, model, key)];
  });
}

/** The preset shown in the composer: explicit chat/global choice, else saved config. */
export function activePermissionPreset(prefs: DesktopPreferences, config: PenguinConfig): PermissionPreset {
  if (isPermissionPreset(prefs.defaults?.permissionPreset)) return prefs.defaults.permissionPreset;
  return derivePermissionPreset(
    prefs.defaults?.permission ?? config.permissions?.mode,
    prefs.defaults?.sandbox ?? config.sandbox?.mode,
  );
}

/** Values a `custom` preset falls back to when it does not pin a mode. */
export function permissionFallback(prefs: DesktopPreferences, config: PenguinConfig): { approval: ApprovalMode; shell: ShellMode } {
  const approval = prefs.defaults?.permission ?? config.permissions?.mode;
  const shell = prefs.defaults?.sandbox ?? config.sandbox?.mode;
  return {
    approval: isApprovalMode(approval) ? approval : "default",
    shell: isShellMode(shell) ? shell : "workspace-write",
  };
}

export function modelSelection(config: PenguinConfig, prefs: DesktopPreferences, saved?: ChatSettings["model"], providerHint?: string, modelHint?: string) {
  const provider = (saved?.provider ?? providerHint ?? prefs.defaults?.provider) || config.model?.provider || "openai-compatible";
  const profile = prefs.providers?.find((item) => item.id === provider);
  const kind = profile ? profileAdapter(profile) : provider;
  const model = saved?.model || modelHint || (prefs.defaults?.provider === provider ? prefs.defaults.model : undefined) ||
    profile?.models[0] || (config.model?.provider === provider ? config.model?.name : undefined) || defaultModelFor(kind);
  return { provider, model, kind, displayName: desktopModelName(profile, model),
    reasoningOptions: desktopReasoningOptions(profile, model),
    reasoningSource: desktopReasoningSource(profile, model) };
}

export function assertModelSelection(prefs: DesktopPreferences, provider: string, model: string) {
  const profile = prefs.providers?.find((item) => item.id === provider);
  if (!model || model.length > 200 || /[\x00-\x1f\x7f]/.test(model) ||
      (profile ? !profile.models.includes(model) : !PROVIDER_ALIASES.some((kind) => kind === provider))) {
    throw new RequestError(400, "Choose a provider and valid model ID. Saved providers require a model in their list.");
  }
}

export function providerModels(config: PenguinConfig, prefs: DesktopPreferences): RuntimeModel[] {
  const selected = modelSelection(config, prefs);
  const models = (prefs.providers ?? []).flatMap((profile) => profile.models.map((id) => ({
    id, name: desktopModelName(profile, id), provider: profile.id,
    defaultModel: selected.provider === profile.id && selected.model === id,
    efforts: reasoningStatus(profileAdapter(profile), id, undefined, desktopReasoningOptions(profile, id)).modes,
  })));
  if (!models.some((model) => model.defaultModel)) models.unshift({
    id: selected.model, provider: selected.provider, name: selected.displayName, defaultModel: true,
    efforts: reasoningStatus(selected.kind, selected.model, config.model?.reasoning, selected.reasoningOptions).modes,
  });
  return models;
}

export async function planRuntimeTurn(context: {
  runtime: AgentRuntime; input: Record<string, unknown>; config: PenguinConfig; runPrefs: DesktopPreferences;
  savedChat: ChatSettings; requestedSession?: Session; runWorkspace: string; workspaceSelected: boolean;
  penguinHome: string; sharedFlags: string[]; attachments: SourceReference[]; readOnlyCommand: boolean;
  isChatRun: boolean; key?: (id: string) => Promise<string | undefined>;
}) {
  const { runtime, input, config, runPrefs, savedChat, requestedSession, runWorkspace, workspaceSelected,
    penguinHome, sharedFlags, attachments, readOnlyCommand, isChatRun, key } = context;
  let runtimeSelection: RuntimeSelection | undefined;
  if (runtime.session === "vendor") {
    runtimeSelection = savedChat.runtimeSelection;
    if (input.runtimeSelection !== undefined) {
      const selection = record(input.runtimeSelection);
      if (typeof selection.model !== "string" || selection.model.length > 200 ||
          typeof selection.effort !== "string" || !/^[a-zA-Z0-9_.-]{1,80}$/.test(selection.effort)) {
        throw new RequestError(400, "Choose a valid runtime model and reasoning effort.");
      }
      runtimeSelection = { model: selection.model, effort: selection.effort };
    }
    if (!workspaceSelected || (requestedSession && requestedSession.workspace !== runWorkspace)) {
      throw new RequestError(400, "Choose the original workspace folder for this runtime conversation.");
    }
    if (config.sandbox?.denyPaths?.some((entry) => !DEFAULT_DENY_PATHS.includes(entry)) || config.sandbox?.readPaths?.length) {
      throw new RequestError(400, "This project uses custom Penguin sandbox paths. Use the Penguin runtime here.");
    }
    const sandbox = createRuntimeSandbox(config.sandbox, runWorkspace, penguinHome, true);
    for (const attachment of attachments) {
      try {
        await resolveAllowedToolPath(runWorkspace, attachment.path, (file) => sandbox.isToolPathDenied(file));
      } catch { throw new RequestError(400, "Attach only files or folders allowed within the active workspace."); }
    }
  }
  const argv = ["run", `--cwd=${runWorkspace}`, ...sharedFlags];
  const overrides = {
    sandbox: savedChat.permissionPreset ? undefined : runPrefs.defaults?.sandbox,
    "max-turns": runPrefs.defaults?.maxTurns, "auto-continue": runPrefs.defaults?.autoContinue, ...record(input.options ?? {}),
  } as Record<string, unknown>;
  let permissionPreset: PermissionPreset | undefined;
  let policy: RuntimePolicy = "workspace-write";
  if (isChatRun) {
    if (input.permissionPreset !== undefined && !isPermissionPreset(input.permissionPreset)) {
      throw new RequestError(400, "Choose a supported permission preset.");
    }
    const requested = isPermissionPreset(input.permissionPreset) ? input.permissionPreset : undefined;
    permissionPreset = requested ?? savedChat.permissionPreset ?? activePermissionPreset(runPrefs, config);
    const resolved = resolvePermissionPreset(permissionPreset, permissionFallback(runPrefs, config));
    policy = resolved.shell === "off" ? "full-access" : resolved.shell;
    if (requested) {
      // The composer preset is the user's choice for this run.
      overrides["permission-mode"] = resolved.approval;
      overrides.sandbox = resolved.shell;
    } else {
      // API clients that pass explicit options keep them.
      if (overrides["permission-mode"] === undefined) overrides["permission-mode"] = resolved.approval;
      if (overrides.sandbox === undefined) overrides.sandbox = resolved.shell;
    }
  }
  if (runtime.modelSource !== "provider") return { runtimeSelection, permissionPreset, policy };
  let runReasoning: ReturnType<typeof reasoningStatus> | undefined;
  if (isChatRun) {
    const selection = modelSelection(config, runPrefs, savedChat.model,
      typeof overrides.provider === "string" ? overrides.provider : undefined,
      typeof overrides.model === "string" ? overrides.model : undefined);
    runReasoning = reasoningStatus(selection.kind, selection.model,
      isReasoningMode(input.reasoning) ? input.reasoning : savedChat.reasoning ?? config.model?.reasoning, selection.reasoningOptions);
    if (input.reasoning !== undefined && runReasoning.selected !== runReasoning.effective) {
      throw new RequestError(400, `${selection.displayName} does not support ${runReasoning.selected} reasoning effort.`);
    }
  }
  if (readOnlyCommand) overrides["permission-mode"] = "plan";
  if (overrides["permission-mode"] === "plan") policy = "read-only";
  else if (isShellMode(overrides.sandbox)) policy = overrides.sandbox === "off" ? "full-access" : overrides.sandbox;
  if (savedChat.model) {
    assertModelSelection(runPrefs, savedChat.model.provider, savedChat.model.model);
    Object.assign(overrides, savedChat.model);
    delete overrides["base-url"];
  }
  let providerTarget: ProviderTarget | undefined;
  if (savedChat.model?.connection) {
    providerTarget = new ApplicationProviders(penguinHome, process.env).target(config, savedChat.model);
  }
  const selection = overrides.provider ?? runPrefs.defaults?.provider;
  const selected = runPrefs.providers?.find((item) => item.id === selection);
  if (selected && !providerTarget) {
    if (overrides.model && !selected.models.includes(String(overrides.model))) {
      throw new RequestError(400, "Choose a saved model for this provider.");
    }
    providerTarget = desktopTarget(selected,
      String(overrides.model || (runPrefs.defaults?.provider === selected.id && runPrefs.defaults.model) || selected.models[0]),
      key);
    delete overrides.provider;
    delete overrides.model;
  }
  for (const flag of options) {
    const value = overrides[flag];
    if (value === undefined || value === "") continue;
    if (typeof value !== "string" || value.length > 2000) throw new RequestError(400, `Invalid ${flag}.`);
    argv.push(`--${flag}=${value}`);
  }

  return { argv, providerTarget, selected, runReasoning, runtimeSelection, permissionPreset, policy };
}
