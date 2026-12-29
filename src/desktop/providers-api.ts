// PENGUIN: Provider and runtime routes: subscriptions, reasoning, model lists, connection tests, runtime settings and commands.
//
//   GET    /api/usage/subscriptions                 usage limits of signed-in subscriptions
//   GET    /api/reasoning                           reasoning modes of a chat's or named model; PATCH saves the chat's mode
//   POST   /api/providers/:id/models/refresh        reload a saved provider's model list
//   POST   /api/providers/:id/test                  test a saved provider
//   POST   /api/providers/models/discover           list the models of a connection that is not saved yet
//   GET    /api/runtime/settings                    agent, project context and sandbox settings; PATCH saves one category
//   GET    /api/commands                            slash commands of a project or chat
//   GET    /api/runtimes                            installed runtimes
//   GET    /api/runtimes/:id/models                 models a runtime offers
//
// The server calls each handler at its own place in the route order.
import type { IncomingMessage, ServerResponse } from "node:http";
import { loadConfig, readUserSettings, saveProjectContext, saveUserConfig, withUserConfigLock, type PenguinConfig } from "../config/index.js";
import { ProviderHttpError } from "../llm/errors.js";
import { isReasoningMode, reasoningStatus } from "../llm/reasoning.js";
import { CORE_PROMPT_VERSION, CORE_SYSTEM_PROMPT } from "../runtime/prompt.js";
import { runtimeDescriptors, runtimeFor } from "../runtime/registry.js";
import { AUTONOMY_RANGES, readRuntimeSettings } from "../runtime/settings.js";
import { createRuntimeSandbox } from "../sandbox/manager.js";
import { appendSessionEvent, chatSettings, redactSecretsInString, type ChatSettings, type Session } from "../sessions/index.js";
import type { ChatCommand } from "./chat.js";
import { bodyOf, HOST_CALL_LIMITS, json, withDeadline } from "./http-core.js";
import { requiresFullAccessConfirmation, resolveEffectiveAccess, resolvePermissionPreset } from "./permissions.js";
import { desktopModelDetails, desktopReasoningDefault, desktopReasoningMetadata, desktopTarget, disabledModelState, ModelSettingsError,
  providerConnection, refreshProviderModelList, type ProviderProfile } from "./providers.js";
import { RequestError, record } from "./request.js";
import { activePermissionPreset, assertModelSelection, modelSelection, permissionFallback, providerModels } from "./runtime-plan.js";
import type { DesktopPreferences } from "./server.js";
import { subscriptionLimits } from "./subscription-limits.js";

export interface ProviderRouteContext {
  settings: {
    subscriptionLimits?: typeof subscriptionLimits;
    preferences?: {
      get(workspace?: string): DesktopPreferences;
      save(update: Record<string, unknown>, workspace: string, config?: PenguinConfig): Promise<void>;
      key(id: string): Promise<string | undefined>;
    };
  };
  /** The launch workspace. */
  workspace: string;
  penguinHome: string;
  activeWorkspace: string;
  activeProject?: { id: string; workspace: string | null };
  prefs: DesktopPreferences;
  /** The window's flag for short exclusive operations. Reads and writes reach the server's own flag. */
  deleting: boolean;
  /** Throws 409 `busy` while an exclusive operation runs. */
  operationGuard(): void;
  /** Throws 409 while an exclusive operation or a run of this conversation is active. */
  sessionGuard(sessionId: string): void;
  nextRun(): { appliesFrom: "next_run"; activeRuns: number };
  sessionById(id: string): Promise<Session>;
  requireProject(id: string): { id: string; workspace: string | null };
  /** `runPrefs` offers only enabled models, plus the one the chat already selected; `savedPrefs` has all of them. */
  chatContext(requestedProject: unknown, session?: Session): {
    project: { workspace: string | null }; projectId: string; runWorkspace: string; runPrefs: DesktopPreferences; savedPrefs: DesktopPreferences;
  };
  chatConfig(runWorkspace: string, runPrefs: DesktopPreferences): Promise<PenguinConfig>;
  settingsTrusted(workspace: string): Promise<boolean>;
  commandsFor(runWorkspace: string, runPrefs: DesktopPreferences, projectId?: string): Promise<ChatCommand[]>;
  desktopChatSettings(events: Session["events"], prefs: DesktopPreferences): ChatSettings;
}

/** Paths handleProviderRoute may answer. The server checks it first, so other routes do not wait for this handler. */
export const PROVIDER_ROUTES = /^\/api\/(?:reasoning$|providers\/|runtime\/settings$|commands$)/;

/** Rejected model settings are a client error naming the field; anything else stays an internal error. */
export function modelSettingsError(error: unknown): unknown {
  return error instanceof ModelSettingsError
    ? new RequestError(400, error.message, "invalid_parameter", { parameter: error.field }) : error;
}

export async function handleSubscriptionUsageRoute(request: IncomingMessage, response: ServerResponse, url: URL,
  ctx: Pick<ProviderRouteContext, "settings">): Promise<boolean> {
  const { settings } = ctx;
  const { pathname } = url;
  if (request.method === "GET" && pathname === "/api/usage/subscriptions") {
    const { providers } = await (settings.subscriptionLimits ?? subscriptionLimits)();
    json(response, { version: 1, providers });
    return true;
  }
  return false;
}

export async function handleProviderRoute(request: IncomingMessage, response: ServerResponse, url: URL,
  ctx: ProviderRouteContext): Promise<boolean> {
  const { settings, workspace, penguinHome, activeWorkspace, activeProject, prefs, operationGuard, sessionGuard, nextRun, sessionById,
    requireProject, chatContext, chatConfig, commandsFor, desktopChatSettings } = ctx;
  const { pathname, searchParams } = url;
  if (["GET", "PATCH"].includes(request.method ?? "") && pathname === "/api/reasoning") {
    const sessionId = searchParams.get("session");
    const session = sessionId === null ? undefined : await sessionById(sessionId);
    const { runWorkspace, runPrefs, savedPrefs } = chatContext(searchParams.get("projectId") ?? undefined, session);
    const config = await chatConfig(runWorkspace, runPrefs);
    const saved = desktopChatSettings(session?.events ?? [], runPrefs);
    const selection = modelSelection(config, runPrefs, saved.model,
      searchParams.get("provider") ?? undefined, searchParams.get("model") ?? undefined);
    // Settings can also inspect a disabled model by naming it.
    assertModelSelection(savedPrefs, selection.provider, selection.model);
    const profile = savedPrefs.providers?.find(({ id }) => id === selection.provider);
    const modelDefault = desktopReasoningDefault(profile, selection.model);
    const status = (reasoning = saved.reasoning ?? (modelDefault ? "default" : config.model?.reasoning)) => {
      const current = reasoningStatus(selection.kind, selection.model, reasoning, selection.reasoningOptions);
      const overrides = current.effective !== "default";
      return { ...current,
        // `resolved` is the mode requests use; `resolvedFrom` says which setting decided it.
        modelDefault: modelDefault ?? "default", resolved: overrides ? current.effective : modelDefault ?? "default",
        resolvedFrom: overrides ? (saved.reasoning || request.method === "PATCH" ? "chat" : "config") : modelDefault ? "model" : "provider",
        ...(profile ? { metadata: desktopReasoningMetadata(profile, selection.model) } : {}),
        disabledModel: disabledModelState(savedPrefs, selection) ?? null };
    };
    if (request.method === "PATCH") {
      if (!session) throw new RequestError(400, "Choose a chat before saving its reasoning effort.");
      const { reasoning } = await bodyOf(request);
      if (!isReasoningMode(reasoning) || !status().modes.some((mode) => mode === reasoning)) {
        throw new RequestError(400, "Choose a reasoning mode supported by the selected model.");
      }
      sessionGuard(session.id);
      ctx.deleting = true;
      try { await appendSessionEvent(session, { type: "meta", chatSettings: { reasoning } }); }
      finally { ctx.deleting = false; }
      json(response, { ...selection, ...status(reasoning) });
    } else json(response, { ...selection, ...status() });
    return true;
  }
  const refreshModelsRoute = pathname.match(/^\/api\/providers\/(profile-[a-z0-9-]+)\/models\/refresh$/);
  if (request.method === "POST" && refreshModelsRoute) {
    if (!settings.preferences) throw new RequestError(409, "Open Code Penguin desktop to refresh a saved provider.");
    const profile = prefs.providers?.find(({ id }) => id === refreshModelsRoute[1]);
    if (!profile) throw new RequestError(404, "Saved provider not found.");
    // Safe during a run: the active run already resolved its provider.
    operationGuard();
    ctx.deleting = true;
    try {
      const discovered = await refreshProviderModelList(profile, settings.preferences.key).catch((error: Error) => {
        throw new RequestError(502, `Model discovery failed. ${error.message}`);
      });
      await settings.preferences.save({ kind: "providerModelList", id: profile.id, ...discovered }, activeWorkspace);
      json(response, { id: profile.id, ...discovered, ...nextRun() });
    } finally { ctx.deleting = false; }
    return true;
  }
  const testProviderRoute = pathname.match(/^\/api\/providers\/(profile-[a-z0-9-]+)\/test$/);
  const discover = pathname === "/api/providers/models/discover";
  if (request.method === "POST" && (testProviderRoute || discover)) {
    const hasBody = Number(request.headers["content-length"] ?? 0) > 0 || request.headers["transfer-encoding"] !== undefined;
    const input = hasBody ? await bodyOf(request) : {};
    let profile: ProviderProfile;
    let model: string | undefined;
    let secret: string | undefined;
    if (discover) {
      let connection;
      try { connection = providerConnection(input); }
      catch { throw new RequestError(400, "Enter a valid API key and HTTPS base URL, or use HTTP for localhost. Omit URL credentials, queries and fragments."); }
      const { baseUrl, enteredUrl, apiKey } = connection;
      const saved = settings.preferences?.get(workspace).providers?.find(({ id }) => id === input.id);
      if (input.id !== undefined && !saved) throw new RequestError(404, "Saved provider not found.");
      secret = apiKey;
      const useSaved = saved?.hasKey && input.key === undefined;
      if (useSaved) {
        if (input.baseUrl !== saved.baseUrl) throw new RequestError(400, "Enter the API key for this endpoint.");
        secret = await settings.preferences?.key(saved.id).catch(() => undefined);
      }
      if (secret && (enteredUrl.includes(secret) || baseUrl.includes(secret))) {
        throw new RequestError(400, "Keep the API key out of the base URL.");
      }
      profile = { id: "profile-discovery", label: "Provider", baseUrl, models: [], hasKey: useSaved,
        adapter: saved?.baseUrl === baseUrl ? saved.adapter : undefined };
    } else {
      if (!settings.preferences) throw new RequestError(409, "Open Code Penguin desktop to test a saved provider.");
      const saved = prefs.providers?.find(({ id }) => id === testProviderRoute?.[1]);
      if (!saved) throw new RequestError(404, "Saved provider not found.");
      profile = saved;
      if (input.model !== undefined && (typeof input.model !== "string" || !input.model || input.model.length > 200 ||
          /[\x00-\x1f\x7f]/.test(input.model))) {
        throw new RequestError(400, "Choose a valid model ID.", "invalid_parameter", { parameter: "model" });
      }
      model = input.model as string | undefined;
      secret = await settings.preferences.key(profile.id).catch(() => undefined);
    }
    const identity = discover ? {} : { id: profile.id };
    const scrub = (text: string) => {
      let clean = secret ? text.split(secret).join("[redacted]") : text;
      clean = redactSecretsInString(clean);
      return clean.length > 500 ? `${clean.slice(0, 499)}…` : clean;
    };
    const controller = new AbortController();
    const onClose = () => { if (!response.writableEnded) controller.abort(); };
    response.on("close", onClose);
    if (response.destroyed) controller.abort();
    const started = Date.now();
    try {
      const listed = await withDeadline((async () => {
        const { provider } = await desktopTarget(profile, model ?? profile.models[0], async () => secret).resolve();
        if (provider.listModelMetadata) return provider.listModelMetadata(controller.signal);
        if (provider.listModels) return (await provider.listModels(controller.signal)).map(id => ({ id, name: undefined }));
        throw new Error("This provider cannot list its models. Send a message to test it.");
      })(), HOST_CALL_LIMITS.providerTestMs, "The provider did not answer within 45 seconds.");
      const unique = new Map<string, string | undefined>();
      for (const { id, name } of listed) {
        if (unique.has(id) || (secret && id.includes(secret))) continue;
        unique.set(id, secret && name?.includes(secret) ? undefined : name);
        if (unique.size === 1000) break;
      }
      const models = [...unique.keys()];
      if (!models.length) throw new Error("The provider did not return any model IDs.");
      json(response, {
        ok: true, ...identity, models, ...(discover ? { names: Object.fromEntries(unique) } : {}), durationMs: Date.now() - started,
        ...(model ? { model, modelAvailable: models.includes(model) } : {}),
      });
    } catch (error) {
      controller.abort();
      const status = error instanceof ProviderHttpError ? error.status : undefined;
      const timedOut = (error instanceof RequestError && error.code === "timeout") ||
        (error instanceof Error && error.name === "TimeoutError");
      json(response, {
        ok: false, ...identity, durationMs: Date.now() - started,
        error: timedOut ? "The provider did not answer in time."
          : scrub(error instanceof Error ? error.message : "The connection test failed."),
        ...(timedOut ? { code: "timeout" } : status ? { code: status === 401 || status === 403 ? "unauthorized" : "http_error", httpStatus: status } : {}),
      });
    } finally { response.off("close", onClose); }
    return true;
  }
  if (pathname === "/api/runtime/settings" && (request.method === "GET" || request.method === "PATCH")) {
    const requestedProject = searchParams.get("projectId");
    const project = requestedProject === null ? activeProject : requireProject(requestedProject);
    const runWorkspace = project?.workspace ?? workspace;
    const runPrefs = settings.preferences?.get(runWorkspace) ?? prefs;
    if (request.method === "PATCH") {
      const input = await bodyOf(request);
      operationGuard();
      const fields = ["agent", "projectContext", "sandbox"].filter((field) => Object.hasOwn(input, field));
      const extraKeys = Object.keys(input).filter((key) => !fields.includes(key));
      const allowedExtra = extraKeys.length === 0 || (fields[0] === "sandbox" && extraKeys.length === 1 && extraKeys[0] === "confirmFullAccess");
      if (fields.length !== 1 || !allowedExtra) throw new RequestError(400, "Update one settings category at a time.");
      ctx.deleting = true;
      try {
        if (input.projectContext !== undefined) {
          if (!project?.workspace) throw new RequestError(409, "Choose a project folder first.");
          let next;
          try {
            const previous = await chatConfig(runWorkspace, runPrefs);
            next = readRuntimeSettings(undefined, { ...previous.projectContext, ...record(input.projectContext) }).project;
          }
          catch (error) { throw new RequestError(400, (error as Error).message); }
          await saveProjectContext(project.workspace, next);
        } else await withUserConfigLock(penguinHome, async () => {
          const user = await readUserSettings(penguinHome);
          let pendingSandboxOff = false;
          let prevConfig: PenguinConfig | undefined;
          if (input.agent !== undefined) {
            try { user.agent = readRuntimeSettings({ ...user.agent, ...record(input.agent) }, undefined).agent; }
            catch (error) { throw new RequestError(400, (error as Error).message); }
          } else {
            const sandbox = record(input.sandbox);
            if (Object.keys(sandbox).some((key) => !["mode", "network", "denyPaths", "allowExternalMcp", "runtimeExecutables"].includes(key))) {
              throw new RequestError(400, "Unknown sandbox setting.");
            }
            pendingSandboxOff = sandbox.mode === "off";
            if (pendingSandboxOff) prevConfig = await chatConfig(runWorkspace, runPrefs);
            user.sandbox = { ...user.sandbox, ...sandbox };
          }
          let validated: PenguinConfig;
          try { validated = await loadConfig({ penguinHome, overrides: user }); }
          catch (error) { throw new RequestError(400, (error as Error).message); }
          if (pendingSandboxOff && prevConfig) {
            const nextConfig = { ...prevConfig, sandbox: validated.sandbox };
            const prevAccess = resolveEffectiveAccess(activePermissionPreset(runPrefs, prevConfig), permissionFallback(runPrefs, prevConfig));
            const nextAccess = resolveEffectiveAccess(activePermissionPreset(runPrefs, nextConfig), permissionFallback(runPrefs, nextConfig));
            if ((prevConfig.sandbox?.mode !== "off" || requiresFullAccessConfirmation(nextAccess, prevAccess)) &&
                input.confirmFullAccess !== true) {
              throw new RequestError(400, "Confirm Full Access before disabling the shell sandbox.", "full_access_unconfirmed");
            }
          }
          await saveUserConfig(penguinHome, user);
        });
      } finally { ctx.deleting = false; }
    }
    const config = await chatConfig(runWorkspace, runPrefs);
    const effective = readRuntimeSettings(config.agent, config.projectContext);
    const permissionPreset = activePermissionPreset(runPrefs, config);
    const fallback = permissionFallback(runPrefs, config);
    const resolved = resolvePermissionPreset(permissionPreset, fallback);
    const mode = resolved.shell;
    const permissionMode = resolved.approval ?? "default";
    const sandbox = createRuntimeSandbox(config.sandbox, runWorkspace, penguinHome, permissionMode === "plan", mode);
    const effectiveMode = sandbox.getMode();
    const effectiveNetwork = effectiveMode === "off" ? "host" : sandbox.network;
    const externalMcpEnabled = sandbox.permitsExternalMcp();
    const diagnostic = searchParams.get("probe") === "true" ? await sandbox.diagnose() : null;
    json(response, {
      ...(request.method === "PATCH" ? nextRun() : {}),
      ...effective, autonomyRanges: AUTONOMY_RANGES, core: { version: CORE_PROMPT_VERSION, text: CORE_SYSTEM_PROMPT },
      projectId: project?.id, projectWorkspace: project?.workspace ?? null,
      sandbox: { mode, customSandbox: fallback.shell, desktopMode: runPrefs.defaults?.sandbox ?? "", permissionPreset, effectiveMode, network: config.sandbox?.network ?? "blocked", effectiveNetwork,
        denyPaths: config.sandbox?.denyPaths ?? [], readPaths: config.sandbox?.readPaths ?? [],
        allowExternalMcp: config.sandbox?.allowExternalMcp ?? false,
        runtimeExecutables: config.sandbox?.runtimeExecutables ?? [],
        externalMcpEnabled, permissionMode, workspace: runWorkspace, diagnostic, isFullAccess: effectiveMode === "off",
        enforcement: sandbox.enforcement(),
        httpMcpEnforcement: externalMcpEnabled ? sandbox.applicationNetworkEnforcement() : null },
    });
    return true;
  }
  if (request.method === "GET" && pathname === "/api/commands") {
    const sessionId = searchParams.get("session");
    const session = sessionId === null ? undefined : await sessionById(sessionId);
    const { projectId, runWorkspace, runPrefs } = chatContext(searchParams.get("projectId") ?? undefined, session);
    json(response, { projectId, commands: await commandsFor(runWorkspace, runPrefs, projectId) });
    return true;
  }
  return false;
}

export async function handleRuntimeModelsRoute(request: IncomingMessage, response: ServerResponse, url: URL,
  ctx: ProviderRouteContext): Promise<boolean> {
  const { sessionById, chatContext, chatConfig, settingsTrusted } = ctx;
  const { pathname, searchParams } = url;
  const modelsRoute = pathname.match(/^\/api\/runtimes\/([a-z-]+)\/models$/);
  if (request.method === "GET" && modelsRoute) {
    const runtime = runtimeFor(modelsRoute[1]);
    if (!runtime) throw new RequestError(400, "Choose a supported runtime.");
    const sessionId = searchParams.get("session");
    const session = sessionId ? await sessionById(sessionId) : undefined;
    const { project, runWorkspace, runPrefs, savedPrefs } = chatContext(searchParams.get("projectId") ?? undefined, session);
    const listedPrefs = searchParams.get("includeDisabled") === "true"
      // Every saved model, with the default resolved as a new choice would be.
      ? { ...savedPrefs, defaults: runPrefs.defaults } : runPrefs;
    if (runtime.features.requiresWorkspace && !project.workspace) throw new RequestError(400, "Choose a workspace folder first.");
    const trusted = await settingsTrusted(runWorkspace);
    if ((runtime.id === "antigravity" || runtime.id === "muse") && !trusted) {
      throw new RequestError(409, `Trust this project and review any settings changes before listing ${runtime.label} models.`, "project_trust_required");
    }
    const models = await withDeadline(runtime.models(runWorkspace, {
      trusted,
      configuration: session && chatSettings(session.events).runtimeConfiguration,
      providers: async () => {
        const config = await chatConfig(runWorkspace, runPrefs);
        return providerModels(config, listedPrefs).map((model) => {
          const profile = savedPrefs.providers?.find(({ id }) => id === model.provider);
          return profile?.models.includes(model.id) ? { ...model, ...desktopModelDetails(profile, model.id, config.cost?.prices) } : model;
        });
      },
    }), HOST_CALL_LIMITS.runtimeModelsMs, `${runtime.label} did not list its models in time.`);
    json(response, { models, source: runtime.modelSource });
    return true;
  }
  return false;
}

export async function handleRuntimesRoute(request: IncomingMessage, response: ServerResponse, url: URL): Promise<boolean> {
  const { pathname } = url;
  if (request.method === "GET" && pathname === "/api/runtimes") {
    const descriptors = await runtimeDescriptors();
    json(response, { runtimes: descriptors.filter((entry) => entry.session === "vendor"), descriptors });
    return true;
  }
  return false;
}
