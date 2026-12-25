// PENGUIN: The server's request listener: what is served before the token check, the token check, every route group in its order
// with the context it needs, and the JSON error replies.
//
// The order is part of the API. Each handler answers only its own paths and returns false for the rest; handleRunRoute comes
// last and answers every remaining path with 404.
import { randomBytes, randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { ApplicationProviders } from "../application/providers.js";
import { sessionRunOwner } from "../application/sessionRunLease.js";
import { ConfigError, updateProjectHooks } from "../config/index.js";
import { writeApproved } from "../config/trust-review.js";
import { configuredTarget } from "../llm/registry.js";
import { installPluginFromSource } from "../plugins/installer.js";
import { carryHookChoices } from "../runtime/capabilities.js";
import { defaultRuntime, runtimes } from "../runtime/registry.js";
import { readRuntimeSettings } from "../runtime/settings.js";
import { createRuntimeSandbox } from "../sandbox/manager.js";
import { chatSettings } from "../sessions/index.js";
import { clearSkillActivation, setSkillActivation } from "../skills/activation.js";
import { handleArtifactRoute } from "./artifacts-api.js";
import { handleCatalogRoute, handleThemeRoute } from "./catalog.js";
import { DICTATION_PREFIX, handleDictationRoute } from "./dictation-api.js";
import { handleCapabilityRoute, handleMcpRoute, handlePluginRoute, handleSkillImportRoute, pluginError, requestAbort,
  type ExtensionRouteContext } from "./extensions-api.js";
import { handleHookRoute, hookItems } from "./hooks-api.js";
import { authorizeRequest, bodyOf, json, serveAsset, setSecurityHeaders } from "./http-core.js";
import { handleMemoryDraftRoute } from "./memory-drafts-api.js";
import { handleOrchestratorMcpRequest, ORCHESTRATOR_MCP_PATH } from "./orchestrator.js";
import { APP_STATE_ROUTES, handleAppearanceRoute, handleAppStateRoute, handleMemoryRoute, handleProjectRoute, handleTrustRoute,
  normalizeSources, noteRevision, PROJECT_ROUTES, type ProjectRouteContext } from "./projects-api.js";
import { handleProviderRoute, handleRuntimeModelsRoute, handleRuntimesRoute, handleSubscriptionUsageRoute, PROVIDER_ROUTES,
  type ProviderRouteContext } from "./providers-api.js";
import { desktopTarget } from "./providers.js";
import { RequestError, record } from "./request.js";
import { handleReviewRoute } from "./review-api.js";
import { handleRunControlRoute, handleRunRoute, RUN_CONTROL_ROUTES, type RunRouteContext } from "./runs-api.js";
import { assertModelSelection, modelSelection } from "./runtime-plan.js";
import { createConversations, worktreeView } from "./server-conversations.js";
import type { DesktopIntegrations } from "./server-integrations.js";
import { createRequestScope } from "./server-request.js";
import type { DesktopWindow } from "./server-window.js";
import { artifactEvent, draftEvent, type DesktopWorkbench } from "./server-workbench.js";
import { assertModelEnabled, desktopChatSettings, handleSessionRoute, SESSION_ROUTES, type SessionRouteContext } from "./sessions-api.js";
import { handleSidechatRoute } from "./sidechat-api.js";
import type { SidechatModel } from "./sidechat.js";
import { handleSkillRoute } from "./skills-api.js";
import { handleStdioMcpProxyRequest, STDIO_MCP_PROXY_PREFIX } from "./stdio-mcp-proxy.js";
import { handleThreadRoute } from "./threads-api.js";
import { handleWorkbenchRoute, WORKBENCH_ROUTES } from "./workbench-api.js";

/** `assets` maps a request path to its static file and content type (server.ts). */
export function createRequestListener(desktop: DesktopWindow, workbench: DesktopWorkbench, integrations: DesktopIntegrations,
  assets: ReadonlyMap<string, readonly string[]>) {
  const { settings, workspace, penguinHome, scope, token, state, detachGraceMs, notify, prefsAt, trustFor, trustSubject, settingsTrusted, assertReviewed, runFlags, isScratch, cachedBriefly,
    runs, runPlugins, operationGuard, exclusive, nextRun, projectGuard, sessionGuard, sessionById, claimSession, stopRunThen, desktopOverrides,
    chatConfig, projectState, pluginRegistry, sidechatStore, sidechats, artifactStore, subagentTranscripts, turnCheckpoints, orchestrators,
    secretVault, stdioMcpProxies, memoryDrafts, uiState, themes, wallpaper, shortcuts, terminals, dictation } = desktop;
  const { serialGitWrite, workbenchContext, projectFilePaths, broadcast, preview, previewScope, stopPreview, revalidateStreams,
    chatFolderChanged, openEventStream } = workbench;
  const { oauthPending, devicePending, dropOAuthFlows, pollDevice, matchesResource, oauthCredential, finishSignIn, showDeviceCode,
    inventoryFor, mcpCredentialState, integrationsFor, runtimeMcp, commandsFor } = integrations;

  // One nonce per start for the <style> elements CodeMirror and xterm create; index.html carries it in a meta tag.
  const styleNonce = randomBytes(16).toString("base64");
  const serve = async (request: IncomingMessage, response: ServerResponse) => {
    const { host } = state;
    setSecurityHeaders(response, styleNonce);
    if (request.headers.host !== host) throw new RequestError(403, "Invalid local host.");
    const { pathname, searchParams } = new URL(request.url ?? "/", `http://${host}`);
    // External runtimes reach delegation over MCP with their run's bearer token,
    // not the desktop token; the handler rejects browser (Origin) requests.
    if (pathname === ORCHESTRATOR_MCP_PATH) {
      await handleOrchestratorMcpRequest(request, response, orchestrators);
      return;
    }
    // Shared local MCP servers, one slot per server and run, each with its own
    // bearer token; same hardening as the delegation endpoint.
    if (pathname.startsWith(STDIO_MCP_PROXY_PREFIX)) {
      await handleStdioMcpProxyRequest(request, response, stdioMcpProxies, pathname.slice(STDIO_MCP_PROXY_PREFIX.length));
      return;
    }
    if (assets.has(pathname) && await serveAsset(request, response, pathname, assets, styleNonce)) return;
    // OAuth redirect target: the browser has no Penguin token, so this one GET
    // is authenticated by the single-use, high-entropy state plus PKCE.
    if (request.method === "GET" && pathname === "/oauth/callback") {
      await finishSignIn(response, searchParams);
      return;
    }
    // Shows the code to enter; like the callback, only the unguessable state opens it.
    if (request.method === "GET" && pathname === "/oauth/device") {
      showDeviceCode(response, searchParams);
      return;
    }
    authorizeRequest(request, token, host);

    if (pathname === "/api/usage/subscriptions" &&
        await handleSubscriptionUsageRoute(request, response, new URL(request.url ?? "/", `http://${host}`), { settings })) return;

    const { prefs, offeredPrefs, projects, selectedProjectId, projectById, requireProject, activeProject, activeWorkspace, activePrefs,
      onboardingProgressFor, memoryForProject, chatContext, trustView, permissionView, skillCatalogFor, mcpNameConfig,
    } = createRequestScope(desktop, integrations);
    if (WORKBENCH_ROUTES.test(pathname) &&
        await handleWorkbenchRoute(request, response, new URL(request.url ?? "/", `http://${host}`), {
          penguinHome, terminals, serialGitWrite, sessionById, chatContext, chatConfig, workbenchContext, trustFor, projectFilePaths,
          normalizeSources, openEventStream,
        })) {
      return;
    }
    // One context for the extension routes (extensions-api.ts); each handler below keeps its place in the route order.
    const extensions: ExtensionRouteContext = {
      settings, host, penguinHome, activeWorkspace, activePrefs, selectedProjectId, pluginRegistry, runPlugins, oauthPending, devicePending,
      get deleting() { return state.deleting; },
      set deleting(value) { state.deleting = value; },
      get activeMarketplaceInspects() { return state.activeMarketplaceInspects; },
      set activeMarketplaceInspects(value) { state.activeMarketplaceInspects = value; },
      operationGuard, nextRun, dropOAuthFlows, pollDevice, matchesResource, oauthCredential, sessionById, chatContext, chatConfig,
      inventoryFor, skillCatalogFor, noteRevision,
    };
    if (pathname.startsWith("/api/mcp/") &&
        await handleMcpRoute(request, response, new URL(request.url ?? "/", `http://${host}`), extensions)) return;
    // One context for the provider and runtime routes (providers-api.ts); each handler below keeps its place in the route order.
    const providerRoutes: ProviderRouteContext = {
      settings, workspace, penguinHome, activeWorkspace, activeProject, prefs,
      get deleting() { return state.deleting; },
      set deleting(value) { state.deleting = value; },
      operationGuard, sessionGuard, nextRun, sessionById, requireProject, chatContext, chatConfig, settingsTrusted, commandsFor, desktopChatSettings,
    };
    if (PROVIDER_ROUTES.test(pathname) &&
        await handleProviderRoute(request, response, new URL(request.url ?? "/", `http://${host}`), providerRoutes)) return;
    const { sessionPayload, namedTarget, reviewerFor, forkConversation, nativeCommand } = createConversations(desktop, { chatContext });
    // One context for the project and settings routes (projects-api.ts); each handler below keeps its place in the route order.
    const projectRoutes: ProjectRouteContext = {
      settings, workspace, penguinHome, prefs, offeredPrefs, projects, selectedProjectId, activeProject, activeWorkspace, activePrefs,
      pluginRegistry, memoryDrafts, uiState, themes,
      get deleting() { return state.deleting; },
      set deleting(value) { state.deleting = value; },
      operationGuard, projectGuard, nextRun, sessionById, requireProject, memoryForProject, chatContext, chatConfig, mcpNameConfig,
      skillCatalogFor, trustView, trustSubject, permissionView, cachedBriefly, projectFilePaths, commandsFor, inventoryFor, mcpCredentialState,
      integrationsFor, isScratch, onboardingProgressFor, assertModelEnabled,
    };
    if ((pathname === "/api/memory" || pathname === "/api/memory/import") &&
        await handleMemoryRoute(request, response, new URL(request.url ?? "/", `http://${host}`), projectRoutes)) return;
    if (pathname === "/api/skills/import" &&
        await handleSkillImportRoute(request, response, new URL(request.url ?? "/", `http://${host}`), extensions)) return;
    if (PROJECT_ROUTES.test(pathname) &&
        await handleProjectRoute(request, response, new URL(request.url ?? "/", `http://${host}`), projectRoutes)) return;
    if (pathname === "/api/capabilities" &&
        await handleCapabilityRoute(request, response, new URL(request.url ?? "/", `http://${host}`), extensions)) return;
    if (pathname.startsWith("/api/runtimes/") &&
        await handleRuntimeModelsRoute(request, response, new URL(request.url ?? "/", `http://${host}`), providerRoutes)) return;
    if ((pathname === "/api/trust" || pathname === "/api/trust/review" || pathname === "/api/permissions") &&
        await handleTrustRoute(request, response, new URL(request.url ?? "/", `http://${host}`), projectRoutes)) return;
    if (pathname === "/api/runtimes" && await handleRuntimesRoute(request, response, new URL(request.url ?? "/", `http://${host}`))) return;
    if (APP_STATE_ROUTES.test(pathname) &&
        await handleAppStateRoute(request, response, new URL(request.url ?? "/", `http://${host}`), projectRoutes)) return;
    // Like the plugin ID pattern behind it, this ignores case.
    if (/^\/api\/plugins(?:\/|$)/i.test(pathname) &&
        await handlePluginRoute(request, response, new URL(request.url ?? "/", `http://${host}`), extensions)) return;
    if ((pathname === "/api/review" || pathname === "/api/review/run") &&
        await handleReviewRoute(request, response, new URL(request.url ?? "/", `http://${host}`), {
          penguinHome, sessionById, body: bodyOf, json,
          projectOf: (session) => chatContext(undefined, session).projectId,
          reviewScope: async (projectId, sessionId) => {
            const { projectId: id, scope } = await workbenchContext(projectId, false, sessionId);
            const config = await chatConfig(scope.workspace, prefsAt(scope.workspace) ?? prefs);
            // `plan` makes the sandbox read-only with network blocked.
            return { projectId: id, scope, projectContext: readRuntimeSettings(config.agent, config.projectContext).project,
              sandbox: createRuntimeSandbox(config.sandbox, scope.workspace, penguinHome, true) };
          },
          reviewerFor,
          beginRun: (projectId: string) => {
            if (state.deleting) throw new RequestError(409, "Another operation is active in this desktop window.", "busy");
            const slot = runs.begin({ id: randomUUID(), kind: "review", projectId });
            return { id: slot.id, abort: slot.abort, end: () => runs.end(slot.id) };
          },
          claimSession: async (sessionId, runId) => {
            try { return await claimSession(sessionId, runId); }
            catch (error) {
              if (error instanceof RequestError && error.status === 409) throw new RequestError(409, error.message, "session_busy");
              throw error;
            }
          },
        })) {
      return;
    }
    if (pathname.startsWith("/api/themes") && await handleThemeRoute(request, response, pathname, { themes, body: bodyOf, json, exclusive })) return;
    if ((pathname === "/api/shortcuts" || pathname === "/api/wallpaper" || pathname === "/api/wallpaper/image") &&
        await handleAppearanceRoute(request, response, new URL(request.url ?? "/", `http://${host}`), { wallpaper, shortcuts, exclusive })) return;
    if (pathname.startsWith("/api/catalog") && await handleCatalogRoute(request, response, pathname, {
      themes, body: bodyOf, json, exclusive, nextRun,
      state: async () => ({
        providers: prefs.providers ?? [], skills: activePrefs.skills ?? [], plugins: await pluginRegistry.list(),
        mcpServers: (await chatConfig(activeWorkspace, activePrefs)).mcpServers ?? {},
      }),
      install: {
        // Unlike adding a server by hand, this grants no project: each project opts in.
        mcp: async (name, setup) => {
          if (!settings.preferences) throw new RequestError(409, "Open the installed desktop application to save settings.");
          const config = await mcpNameConfig(name);
          if (Object.hasOwn(activePrefs.mcp ?? {}, name)) {
            throw new RequestError(409, `You already have an MCP server named "${name}".`, "mcp_name_taken", { name });
          }
          await settings.preferences.save({ kind: "mcp", name, ...setup, catalogId: name }, activeWorkspace, config);
        },
        skill: async (skill) => {
          if (!settings.preferences) throw new RequestError(409, "Open the installed desktop application to save settings.");
          if ((await skillCatalogFor(selectedProjectId ?? null)).skills.some(({ id }) => id === skill.id)) {
            throw new RequestError(409, `Another skill already uses the ID "${skill.id}".`, "skill_exists", { id: skill.id });
          }
          await settings.preferences.save({ kind: "skill", ...skill, enabled: "true" }, activeWorkspace);
        },
        plugin: async (catalogId) => {
          const { signal, cleanup } = requestAbort(response);
          try { await installPluginFromSource(pluginRegistry, { catalogId }, { cloneImpl: settings.pluginInstaller?.cloneImpl, signal }); }
          catch (error) { pluginError(error); }
          finally { cleanup(); }
        },
      },
    })) return;
    if (pathname.startsWith("/api/sessions/") && /\/artifacts(?:\/[^/]+)?$/i.test(pathname) &&
        await handleArtifactRoute(request, response, new URL(request.url ?? "/", `http://${host}`), {
          store: artifactStore, sessionById, body: bodyOf, json,
          changed: (session, action, artifact) => {
            let projectId: string | undefined;
            try { projectId = chatContext(undefined, session).projectId; } catch { projectId = undefined; }
            broadcast(projectId, artifactEvent(session.id, action, artifact));
          },
        })) {
      return;
    }
    if (pathname.startsWith("/api/memory/drafts") &&
        await handleMemoryDraftRoute(request, response, new URL(request.url ?? "/", `http://${host}`), {
          store: memoryDrafts, body: bodyOf, json, exclusive, canWrite: Boolean(settings.preferences),
          project: (id) => {
            const project = requireProject(id ?? selectedProjectId ?? "");
            const brain = memoryForProject(project);
            return {
              id: project.id, workspace: project.workspace,
              createNote: async (name, content) => {
                if (project.workspace && !(await stat(project.workspace).then((info) => info.isDirectory(), () => false))) {
                  throw new RequestError(409, "The project's folder no longer exists.", "workspace_missing");
                }
                return brain.manager.createBrainFile(brain.workspace, content, name);
              },
              noteNames: () => brain.manager.listBrainFiles(brain.workspace),
            };
          },
          changed: (projectId, action, draft) => broadcast(projectId, draftEvent(action, draft)),
        })) {
      return;
    }
    if ((pathname === "/api/hooks" || pathname.startsWith("/api/hooks/")) &&
        await handleHookRoute(request, response, new URL(request.url ?? "/", `http://${host}`), {
          view: async (requestedProject) => {
            const { project, projectId, runWorkspace, runPrefs } = chatContext(requestedProject);
            const [config, installed, trusted] = await Promise.all([chatConfig(runWorkspace, runPrefs), pluginRegistry.list(), settingsTrusted(runWorkspace)]);
            const inventory = await inventoryFor(config, installed, runWorkspace, runPrefs);
            return { projectId, workspace: runWorkspace, folder: project.workspace ?? null, trusted, sources: inventory.hooks, global: runPrefs.hooks ?? [],
              items: hookItems(await inventory.resolve(defaultRuntime), inventory.hooks, installed) };
          },
          body: bodyOf, json, nextRun, exclusive,
          saveGlobal: settings.preferences && ((update, target) => settings.preferences!.save(update, target)),
          saveProject: async (target, change) => writeApproved(await trustSubject(target), ".penguin/settings.json", () => updateProjectHooks(target, change)),
          carryChoices: (from, to) => carryHookChoices(penguinHome, from, to),
          enable: async (projectId, id) => {
            const { runWorkspace, runPrefs } = chatContext(projectId);
            const inventory = await inventoryFor(await chatConfig(runWorkspace, runPrefs), await pluginRegistry.list(), runWorkspace, runPrefs);
            const entry = (await inventory.resolve(defaultRuntime)).find((item) => item.id === id);
            if (entry?.reason === "user") await inventory.store(defaultRuntime).toggle(inventory.entries, defaultRuntime.capabilities, id, true);
          },
        })) return;
    if ((pathname === "/api/skills" || (pathname.startsWith("/api/skills/") && pathname !== "/api/skills/import")) &&
        await handleSkillRoute(request, response, new URL(request.url ?? "/", `http://${host}`), {
          catalog: (projectId) => skillCatalogFor(projectId),
          setEnabled: async (projectId, skill, enabled) => {
            if (skill.scope === "global") {
              await setSkillActivation(penguinHome, skill.id, enabled, enabled ? skill.revision : undefined);
              return;
            }
            // Repository skills: this workspace's choice, for every runtime that offers it.
            const { inventory } = await skillCatalogFor(projectId);
            for (const runtime of Object.values(runtimes)) {
              const result = await inventory.store(runtime).toggle(inventory.entries, runtime.capabilities, `skill:${skill.id}`, enabled);
              if (runtime.id === defaultRuntime.id && !result.saved) {
                throw new RequestError(409, "This skill cannot be switched in this project.", "skill_not_toggleable");
              }
            }
          },
          userSkills: settings.preferences ? {
            list: () => settings.preferences!.get(activeWorkspace).skills ?? [],
            save: async (skill) => {
              await settings.preferences!.save({ kind: "skill", ...skill, enabled: skill.enabled === false ? "false" : "true" }, activeWorkspace);
            },
            remove: async (id) => {
              await settings.preferences!.save({ kind: "removeSkill", id }, activeWorkspace);
              await clearSkillActivation(penguinHome, id).catch(() => undefined);
            },
          } : null,
          body: bodyOf, exclusive,
          json: (target, value, status) => json(target, request.method === "GET" ? value : { ...record(value), ...nextRun() }, status),
        })) {
      return;
    }
    if (pathname === DICTATION_PREFIX || pathname.startsWith(`${DICTATION_PREFIX}/`)) {
      await handleDictationRoute(request, response, new URL(request.url ?? "/", `http://${host}`), {
        service: dictation, body: bodyOf, json,
        textModel: async (input) => {
          const { runWorkspace, runPrefs } = chatContext(input.projectId);
          if (typeof input.provider !== "string" || typeof input.model !== "string") {
            throw new RequestError(400, "Choose a text model first.", "invalid_parameter", { parameter: "model" });
          }
          try { assertModelSelection(runPrefs, input.provider, input.model); }
          catch (error) { throw new RequestError(400, (error as Error).message, "invalid_parameter", { parameter: "model" }); }
          const target = namedTarget(await chatConfig(runWorkspace, runPrefs), runPrefs, { provider: input.provider, model: input.model });
          if (!target) throw new RequestError(409, "The chat's text model is not available.", "chat_model_required");
          return target.resolve();
        },
      });
      return;
    }
    if (pathname.startsWith("/api/sessions/") && /\/sidechat(?:\/(?:messages|stop))?$/i.test(pathname) &&
        await handleSidechatRoute(request, response, new URL(request.url ?? "/", `http://${host}`), {
          store: sidechatStore, manager: sidechats, sessionById, body: bodyOf, json,
          projectName: (session) => { try { return chatContext(undefined, session).project.name; } catch { return undefined; } },
          mainRunActive: async (session) => Boolean(runs.bySession(session.id)) ||
            Boolean(await sessionRunOwner(penguinHome, session.id).catch(() => undefined)),
          describeModel: async (session, requested) => {
            const { runWorkspace, runPrefs } = chatContext(undefined, session);
            const config = await chatConfig(runWorkspace, runPrefs);
            if (requested) {
              try { assertModelSelection(runPrefs, requested.provider, requested.model); }
              catch (error) {
                throw new RequestError(400, error instanceof Error ? error.message : "Choose a configured model.", "invalid_model");
              }
            }
            const selection = modelSelection(config, runPrefs, requested ?? chatSettings(session.events).model ?? undefined);
            const profile = runPrefs.providers?.find((item) => item.id === selection.provider);
            return { provider: selection.provider, providerLabel: profile?.label ?? selection.kind, model: selection.model,
              displayName: selection.displayName };
          },
          // Exactly the described model: no fallback route, so another provider never answers silently.
          resolveModel: async (session, model: SidechatModel) => {
            const { runWorkspace, runPrefs, savedPrefs } = chatContext(undefined, session);
            const config = await chatConfig(runWorkspace, runPrefs);
            const saved = chatSettings(session.events).model;
            if (saved?.connection && saved.provider === model.provider && saved.model === model.model) {
              return new ApplicationProviders(penguinHome, process.env).target(config, saved).resolve();
            }
            const profile = savedPrefs.providers?.find((item) => item.id === model.provider);
            if (profile) return desktopTarget(profile, model.model, settings.preferences?.key).resolve();
            const spec = config.model?.provider === model.provider ? { ...config.model, name: model.model, model: model.model }
              : { provider: model.provider, name: model.model, model: model.model };
            return configuredTarget(spec).resolve();
          },
        })) {
      return;
    }
    if ((pathname.startsWith("/api/threads") || pathname === "/api/usage/rate-limits" || pathname.startsWith("/api/context/")) &&
        await handleThreadRoute(request, response, new URL(request.url ?? "/", `http://${host}`), {
          penguinHome, projects,
          // Thread operations are conversation-scoped and protected by run leases,
          // so runs in other conversations do not block them.
          busy: (sessionId) => state.deleting || Boolean(sessionId && runs.bySession(sessionId)),
          stopRunThen,
          beforeDelete: (sessionIds) => sidechats.closeSessions(sessionIds),
          exclusive, sessionById, body: bodyOf, json,
          projectScope: async (projectId, sessionId) => {
            const { scope } = await workbenchContext(projectId, false, sessionId);
            const config = await chatConfig(scope.workspace, prefsAt(scope.workspace) ?? prefs);
            return { ...scope, loadInstructionFiles: readRuntimeSettings(config.agent, config.projectContext).project.loadInstructionFiles !== false };
          },
          compactionDefaults: async (session) => {
            const { runWorkspace, runPrefs } = chatContext(undefined, session);
            const config = await chatConfig(runWorkspace, runPrefs);
            return { keepMessages: config.compaction?.keepMessages, idleMinutes: config.compaction?.idleMinutes,
              focus: chatSettings(session.events).compactFocus ?? config.compaction?.focus };
          },
        })) {
      return;
    }
    // The conversation routes (sessions-api.ts).
    const sessionRoutes: SessionRouteContext = {
      settings, workspace, penguinHome, scope, projects, selectedProjectId, pluginRegistry, runs, sidechats, secretVault,
      subagentTranscripts, turnCheckpoints,
      get deleting() { return state.deleting; },
      set deleting(value) { state.deleting = value; },
      sessionGuard, sessionById, claimSession, projectById, requireProject, chatContext, chatConfig, workbenchContext, trustFor, settingsTrusted, assertReviewed, runFlags,
      serialGitWrite, worktreeView, chatFolderChanged, sessionPayload, permissionView, forkConversation, inventoryFor, runtimeMcp,
    };
    if (SESSION_ROUTES.test(pathname) &&
        await handleSessionRoute(request, response, new URL(request.url ?? "/", `http://${host}`), sessionRoutes)) return;
    // The run routes (runs-api.ts) come last: handleRunRoute answers every remaining path with 404.
    const runRoutes: RunRouteContext = {
      settings, host, penguinHome, selectedProjectId, detachGraceMs, pluginRegistry, runs, runPlugins, preview, artifactStore, memoryDrafts,
      subagentTranscripts, turnCheckpoints, orchestrators, secretVault, stdioMcpProxies,
      get deleting() { return state.deleting; },
      set deleting(value) { state.deleting = value; },
      get browserOwner() { return state.browserOwner; },
      set browserOwner(value) { state.browserOwner = value; },
      sessionGuard, sessionById, claimSession, projectState, chatContext, chatConfig, desktopOverrides, workbenchContext, trustFor, settingsTrusted, assertReviewed, runFlags,
      serialGitWrite, memoryForProject, commandsFor, nativeCommand, inventoryFor, runtimeMcp, previewScope, stopPreview, broadcast,
      artifactEvent, draftEvent, notify,
    };
    if (RUN_CONTROL_ROUTES.test(pathname) &&
        await handleRunControlRoute(request, response, new URL(request.url ?? "/", `http://${host}`), runRoutes)) return;
    await handleRunRoute(request, response, new URL(request.url ?? "/", `http://${host}`), runRoutes);
  };

  return (request: IncomingMessage, response: ServerResponse): void => {
    // Settings changes can remove or repoint a streamed project.
    if (request.method !== "GET") response.once("finish", revalidateStreams);
    void serve(request, response).catch((failure: unknown) => {
      if (response.destroyed || response.writableEnded) return;
      if (response.headersSent) { response.end(); return; }
      // A settings file the user has to repair is not a server fault; the page names it (renderBootFailure).
      const error = failure instanceof ConfigError ? new RequestError(409, failure.message, "config_invalid") : failure;
      json(response, {
        error: error instanceof Error ? error.message : String(error),
        ...(error instanceof RequestError && error.code ? { code: error.code } : {}),
        ...(error instanceof RequestError && error.details ? { details: error.details } : {}),
      }, error instanceof RequestError ? error.status : 500);
    });
  };
}
