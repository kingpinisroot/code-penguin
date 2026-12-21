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
import { derivePermissionPreset, isApprovalMode, isPermissionPreset, isShellMode, requiresFullAccessConfirmation,
  resolveEffectiveAccess, type ApprovalMode, type PermissionPreset, type ShellMode } from "./permissions.js";
import { RequestError, record } from "./request.js";

const options = ["provider", "model", "base-url", "permission-mode", "sandbox", "max-turns", "auto-continue"] as const;
// Options an API client may pass per run. The provider endpoint is not one of
// them: it receives the provider credentials, so it comes from saved settings.
const CLIENT_OPTIONS = new Set(["provider", "model", "permission-mode", "sandbox", "max-turns", "auto-continue"]);
const APPROVAL_ORDER: readonly ApprovalMode[] = ["plan", "default", "accept-edits", "bypass"];
const SHELL_ORDER: readonly ShellMode[] = ["read-only", "workspace-write", "off"];

/**
 * Per-run client options. They may narrow the effective approval and shell
 * modes (for example ask for plan mode) but never widen them, and they cannot
 * redirect the provider endpoint.
 */
function clientRunOptions(value: unknown, effective: { approval?: ApprovalMode; shell: ShellMode }): Record<string, unknown> {
  const client = record(value ?? {});
  if (Object.hasOwn(client, "base-url")) {
    throw new RequestError(400, "Run options cannot change the provider base URL. Save it with the provider instead.", "forbidden_option");
  }
  const approval = client["permission-mode"];
  if (approval !== undefined) {
    if (!isApprovalMode(approval)) throw new RequestError(400, "Invalid permission-mode.");
    if (APPROVAL_ORDER.indexOf(approval) > APPROVAL_ORDER.indexOf(effective.approval ?? "default")) {
      throw new RequestError(400, `Run options cannot raise the permission mode above ${effective.approval ?? "default"}. Change the chat's permission preset instead.`, "forbidden_option");
    }
  }
  const shell = client.sandbox;
  if (shell !== undefined) {
    if (!isShellMode(shell)) throw new RequestError(400, "Invalid sandbox.");
    if (SHELL_ORDER.indexOf(shell) > SHELL_ORDER.indexOf(effective.shell)) {
      throw new RequestError(400, `Run options cannot widen the sandbox beyond ${effective.shell}. Change the chat's permission preset instead.`, "forbidden_option");
    }
  }
  return Object.fromEntries(Object.entries(client).filter(([key]) => CLIENT_OPTIONS.has(key)));
}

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

export function parseRuntimeSelection(value: unknown): RuntimeSelection {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new RequestError(400, "Choose a valid runtime model and reasoning effort.");
  }
  const { model, effort, fast, ultracode } = value as Record<string, unknown>;
  if ([fast, ultracode].some((mode) => mode !== undefined && typeof mode !== "boolean")) {
    throw new RequestError(400, "Choose on or off for Fast mode and Ultracode.");
  }
  if (typeof model !== "string" || model.length > 200 ||
      /[\x00-\x1f\x7f\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/.test(model) ||
      typeof effort !== "string" || !/^[a-zA-Z0-9_.-]{1,80}$/.test(effort)) {
    throw new RequestError(400, "Choose a valid runtime model and reasoning effort.");
  }
  return { model, effort, ...(fast ? { fast: true } : {}), ...(ultracode ? { ultracode: true } : {}) };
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
    runtimeSelection = savedChat.runtimeSelection ?? undefined;
    if (input.runtimeSelection !== undefined) {
      runtimeSelection = parseRuntimeSelection(input.runtimeSelection);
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
  if (isChatRun && input.permissionPreset !== undefined && !isPermissionPreset(input.permissionPreset)) {
    throw new RequestError(400, "Choose a supported permission preset.");
  }
  const requested = isChatRun && isPermissionPreset(input.permissionPreset) ? input.permissionPreset : undefined;
  const savedPreset = savedChat.permissionPreset ?? activePermissionPreset(runPrefs, config);
  const fallback = permissionFallback(runPrefs, config);
  const previousAccess = resolveEffectiveAccess(savedPreset, fallback);
  // Full Access removes the sandbox, so a request can only turn it on with an
  // explicit confirmation; a chat that already uses it keeps it.
  const unconfirmed = () =>
    new RequestError(400, "Confirm Full Access before enabling it for this chat.", "full_access_unconfirmed");
  const baseline = resolveEffectiveAccess(isChatRun ? savedPreset : activePermissionPreset(runPrefs, config), fallback);
  // Any requested preset that enables Full Access (including `custom` over a
  // sandbox-off fallback) must be confirmed upfront before persisting on the chat,
  // even if a slash command like /plan narrows the current turn.
  if (requested !== undefined && input.confirmFullAccess !== true &&
      requiresFullAccessConfirmation(resolveEffectiveAccess(requested, fallback), previousAccess)) throw unconfirmed();
  const overrides = {
    "max-turns": runPrefs.defaults?.maxTurns, "auto-continue": runPrefs.defaults?.autoContinue,
    ...clientRunOptions(input.options, baseline),
  } as Record<string, unknown>;
  let permissionPreset: PermissionPreset | undefined;
  let policy: RuntimePolicy = baseline.policy;
  let presetApproval: ApprovalMode | undefined = baseline.approval;
  if (isChatRun) {
    permissionPreset = requested ?? savedPreset;
    const resolved = resolveEffectiveAccess(permissionPreset, fallback);
    policy = resolved.policy;
    presetApproval = resolved.approval;
    if (requested) {
      // The composer preset is the user's choice for this run.
      overrides["permission-mode"] = resolved.approval;
      overrides.sandbox = resolved.shell;
    } else {
      // API clients may narrow the saved preset with explicit options.
      if (overrides["permission-mode"] === undefined) overrides["permission-mode"] = resolved.approval;
      if (overrides.sandbox === undefined) overrides.sandbox = resolved.shell;
    }
  } else {
    if (overrides["permission-mode"] === undefined) overrides["permission-mode"] = baseline.approval;
    if (overrides.sandbox === undefined) overrides.sandbox = baseline.shell;
  }
  // Read-only commands narrow every runtime the same way, before any return.
  if (readOnlyCommand) overrides["permission-mode"] = "plan";
  const planned = overrides["permission-mode"] === "plan";
  if (planned) policy = "read-only";
  else if (isShellMode(overrides.sandbox)) policy = overrides.sandbox === "off" ? "full-access" : overrides.sandbox;
  // Any requested preset that ends up without a sandbox (including `custom`
  // over a sandbox-off fallback) needs the same confirmation as Full Access.
  if (requested !== undefined && input.confirmFullAccess !== true &&
      requiresFullAccessConfirmation({ isFullAccess: policy === "full-access" }, previousAccess)) throw unconfirmed();
  // The run's approval mode (Penguin delegates of an external lead ask exactly
  // when a Penguin lead would). A read-only run always plans.
  const approvalFor = (current: RuntimePolicy): ApprovalMode | undefined => current === "read-only" ? "plan"
    : isApprovalMode(overrides["permission-mode"]) ? overrides["permission-mode"] : presetApproval;
  if (runtime.modelSource !== "provider") return { runtimeSelection, permissionPreset, policy, approval: approvalFor(policy) };
  // A chat run that names both provider and model chooses them over the
  // chat's saved model, and the choice is saved on the chat.
  const client = isChatRun ? record(input.options ?? {}) : {};
  const explicit = typeof client.provider === "string" && client.provider && typeof client.model === "string" && client.model
    ? { provider: client.provider, model: client.model } : undefined;
  if (explicit) assertModelSelection(runPrefs, explicit.provider, explicit.model);
  // Naming the saved model again keeps its saved connection.
  const keepsSaved = !explicit || (savedChat.model?.provider === explicit.provider && savedChat.model.model === explicit.model);
  const savedModel = keepsSaved ? savedChat.model : undefined;
  const persistModel = explicit ? { provider: explicit.provider, model: explicit.model } : undefined;
  let runReasoning: ReturnType<typeof reasoningStatus> | undefined;
  if (isChatRun) {
    const selection = modelSelection(config, runPrefs, savedModel,
      typeof overrides.provider === "string" ? overrides.provider : undefined,
      typeof overrides.model === "string" ? overrides.model : undefined);
    runReasoning = reasoningStatus(selection.kind, selection.model,
      isReasoningMode(input.reasoning) ? input.reasoning : savedChat.reasoning ?? config.model?.reasoning, selection.reasoningOptions);
    if (input.reasoning !== undefined && runReasoning.selected !== runReasoning.effective) {
      throw new RequestError(400, `${selection.displayName} does not support ${runReasoning.selected} reasoning effort.`);
    }
  }
  if (savedModel) {
    assertModelSelection(runPrefs, savedModel.provider, savedModel.model);
    Object.assign(overrides, savedModel);
    delete overrides["base-url"];
  }
  let providerTarget: ProviderTarget | undefined;
  if (savedModel?.connection) {
    providerTarget = new ApplicationProviders(penguinHome, process.env).target(config, savedModel);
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

  return { argv, providerTarget, selected, runReasoning, runtimeSelection, permissionPreset, policy, approval: approvalFor(policy),
    persistModel };
}
