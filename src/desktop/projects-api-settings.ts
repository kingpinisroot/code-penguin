// PENGUIN: Settings routes: preferences, folder trust and permissions, shortcuts and the wallpaper.
import type { IncomingMessage, ServerResponse } from "node:http";
import { ConfigError, normalizeTrustFolder, projectTrust, readTrustedProjects, setProjectTrust, type PenguinConfig } from "../config/index.js";
import { approveTrustReview, forgetTrust, recordTrust, trustReviewDetails } from "../config/trust-review.js";
import { clearSkillActivation, setSkillActivation } from "../skills/activation.js";
import { bodyOf, json } from "./http-core.js";
import { grantMcpServers } from "./mcp-preferences.js";
import { isPermissionPreset, isShellMode, requiresFullAccessConfirmation, resolveEffectiveAccess } from "./permissions.js";
import type { AppearanceRouteContext, ProjectRouteContext } from "./projects-api-types.js";
import { offeredPreferences, type Selection } from "./providers.js";
import { modelSettingsError } from "./providers-api.js";
import { RequestError, record } from "./request.js";
import { activePermissionPreset, permissionFallback } from "./runtime-plan.js";
import type { DesktopPreferences } from "./server-types.js";
import { skillRevision } from "./skill-catalog.js";
import { WALLPAPER_LIMITS } from "./wallpaper.js";

export function notificationDefaults(values?: DesktopPreferences["defaults"]) {
  return {
    notifyApprovals: values?.notifyApprovals !== false,
    notifyFinishedRuns: values?.notifyFinishedRuns !== false,
    approvalSound: values?.approvalSound !== false,
  };
}

/** Saved default and fallbacks an update had to change because their model was removed or disabled. */
function selectionChanges(before: Selection | undefined, after: Selection | undefined) {
  const pair = (selection: Selection | undefined) => selection?.provider && selection.model
    ? { provider: selection.provider, model: selection.model } : null;
  const from = pair(before);
  const to = pair(after);
  const removed = (before?.fallbacks ?? []).filter((item) =>
    !(after?.fallbacks ?? []).some(({ provider, model }) => provider === item.provider && model === item.model));
  const changed = from && (from.provider !== to?.provider || from.model !== to?.model);
  const clearedUtilityModel = Boolean(before?.utilityModel && !after?.utilityModel);
  return changed || removed.length || clearedUtilityModel
    ? { ...(changed ? { default: { from, to } } : {}), ...(removed.length ? { removedFallbacks: removed } : {}),
      ...(clearedUtilityModel ? { clearedUtilityModel: true } : {}) } : undefined;
}

/** A trust folder from a request: absolute, no `..`, and (when granting) an existing folder. */
async function normalizeTrustTarget(value: unknown, mustExist = true): Promise<string> {
  if (mustExist) return normalizeTrustFolder(value, true);
  return normalizeTrustFolder(value, true).catch(() => normalizeTrustFolder(value, false));
}

function trustError(error: unknown): unknown {
  return error instanceof ConfigError ? new RequestError(400, error.message, "invalid_path") : error;
}

/** The folder a trust review is about: where the named chat works, the named project, or the open one. */
async function reviewTarget({ sessionById, chatContext, requireProject, activeWorkspace }: ProjectRouteContext, sessionId: unknown,
  projectId: unknown): Promise<string> {
  if (sessionId !== undefined && sessionId !== null) {
    if (typeof sessionId !== "string") throw new RequestError(400, "Invalid session.");
    return chatContext(undefined, await sessionById(sessionId)).runWorkspace;
  }
  if (projectId === undefined || projectId === null) return activeWorkspace;
  if (typeof projectId !== "string") throw new RequestError(400, "Invalid project ID.");
  const { workspace } = requireProject(projectId);
  if (!workspace) throw new RequestError(400, "This project has no folder.", "no_workspace");
  return workspace;
}

/** `/api/trust/review`: what changed in a trusted project's settings, and the user's approval of exactly that content. */
async function handleTrustReview(request: IncomingMessage, response: ServerResponse, searchParams: URLSearchParams,
  ctx: ProjectRouteContext): Promise<void> {
  if (request.method === "GET") {
    const target = await reviewTarget(ctx, searchParams.get("session"), searchParams.get("projectId"));
    json(response, { review: await trustReviewDetails(await ctx.trustSubject(target)) ?? null });
    return;
  }
  const input = await bodyOf(request);
  if (typeof input.fingerprint !== "string" || !/^[0-9a-f]{64}$/.test(input.fingerprint)) {
    throw new RequestError(400, "Name the reviewed content.", "invalid_fingerprint");
  }
  if (input.confirm !== true) throw new RequestError(400, "Confirm that you trust these changes.", "trust_unconfirmed");
  const target = await reviewTarget(ctx, input.session, input.projectId);
  const subject = await ctx.trustSubject(target);
  if (!subject.trust.trusted) throw new RequestError(409, "This project is not trusted.", "not_trusted");
  if (!await approveTrustReview(subject, input.fingerprint)) {
    throw new RequestError(409, "The project settings changed again. Review the current changes.", "trust_review_changed");
  }
  json(response, { ...await ctx.trustView(target), ...ctx.nextRun() });
}

/** `PUT /api/preferences`. handleProjectRoute ends with it, so it shares that handler's place in the route order. */
export async function handlePreferencesRoute(request: IncomingMessage, response: ServerResponse, url: URL,
  ctx: ProjectRouteContext): Promise<boolean> {
  const { settings, penguinHome, prefs, selectedProjectId, activeProject, activeWorkspace, activePrefs, operationGuard, nextRun, chatConfig,
    mcpNameConfig, skillCatalogFor, assertModelEnabled } = ctx;
  const { pathname } = url;
  if (request.method === "PUT" && pathname === "/api/preferences") {
    if (!settings.preferences) throw new RequestError(409, "Open the installed desktop application to save settings.");
    const update = await bodyOf(request);
    if (update.kind === "notifications") {
      for (const key of Object.keys(notificationDefaults())) {
        if (update[key] !== undefined && typeof update[key] !== "boolean") {
          throw new RequestError(400, "Expected a boolean notification setting.", "invalid_parameter", { parameter: key });
        }
      }
      Object.assign(update, notificationDefaults(update));
    }
    if (update.kind === "providerModelList") throw new RequestError(400, "Use the model list refresh endpoint.");
    // Configuration changes apply to the next run; the active run captured
    // its configuration when it started.
    operationGuard();
    ctx.deleting = true;
    let changedSelections: ReturnType<typeof selectionChanges>;
    try {
      let config: PenguinConfig | undefined;
      if (update.kind === "mcp" && typeof update.name === "string") config = await mcpNameConfig(update.name.trim());
      // Saved defaults that remove the shell sandbox apply to every later
      // chat, so turning them on takes the same confirmation as a chat.
      const savedDefaults = structuredClone(settings.preferences.get(activeWorkspace).defaults);
      if (update.kind === "permissionPreset" || update.kind === "desktopSandbox" ||
          (update.kind === "defaults" && update.permission !== undefined)) {
        // Compare effective access: a `custom` preset over a sandbox-off
        // fallback, or relaxing legacy permission from `plan` under `sandbox: off`,
        // is Full Access too.
        const accessConfig = config ?? await chatConfig(activeWorkspace, activePrefs);
        const prevFallback = permissionFallback(activePrefs, accessConfig);
        const prevPreset = activePermissionPreset(activePrefs, accessConfig);
        const prevAccess = resolveEffectiveAccess(prevPreset, prevFallback);
        let nextAccess = prevAccess;
        if (update.kind === "permissionPreset") {
          if (isPermissionPreset(update.preset)) nextAccess = resolveEffectiveAccess(update.preset, prevFallback);
        } else if (update.kind === "desktopSandbox") {
          if (isShellMode(update.sandbox)) nextAccess = resolveEffectiveAccess(prevPreset, { ...prevFallback, shell: update.sandbox });
        } else if (update.kind === "defaults" && typeof update.permission === "string") {
          const nextPrefs: DesktopPreferences = {
            ...activePrefs,
            defaults: { ...activePrefs.defaults, permission: update.permission },
          };
          nextAccess = resolveEffectiveAccess(
            activePermissionPreset(nextPrefs, accessConfig),
            permissionFallback(nextPrefs, accessConfig),
          );
        }
        const enablesFullAccess = requiresFullAccessConfirmation(nextAccess, prevAccess) ||
          (update.kind === "desktopSandbox" && update.sandbox === "off" && savedDefaults?.sandbox !== "off");
        if (enablesFullAccess && update.confirmFullAccess !== true) {
          throw new RequestError(400, "Confirm Full Access before saving it as the default.", "full_access_unconfirmed");
        }
      }
      // New defaults and fallbacks must be enabled models.
      if (update.kind === "defaults") assertModelEnabled(prefs, update.provider, update.model);
      if (update.kind === "providerFallbacks" && Array.isArray(update.fallbacks)) {
        for (const target of update.fallbacks) assertModelEnabled(prefs, record(target).provider, record(target).model);
      }
      if (update.kind === "utilityModel") {
        for (const flag of ["autoTitle", "handoffSummary"] as const) {
          if (update[flag] !== undefined && typeof update[flag] !== "boolean") {
            throw new RequestError(400, "Expected a boolean utility model setting.", "invalid_parameter", { parameter: flag });
          }
        }
        if (update.provider !== undefined && update.provider !== null && update.provider !== "") {
          assertModelEnabled(prefs, update.provider, update.model);
        }
      }
      if (update.kind === "providerModelSettings" &&
          !settings.preferences.get(activeWorkspace).providers?.some(({ id }) => id === update.id)) {
        throw new RequestError(400, "Choose a saved provider.", "invalid_parameter", { parameter: "id" });
      }
      let skillChoice: { id: string; enabled: boolean; revision?: string } | undefined;
      if (["skill", "toggleSkill", "removeSkill"].includes(String(update.kind))) {
        // Same rules as /api/skills: one global activation, and only the
        // user's own skills can be changed or removed.
        const id = typeof update.id === "string" ? update.id.trim() : "";
        const skill = (await skillCatalogFor(selectedProjectId ?? null)).skills.find((entry) => entry.id === id);
        if (update.kind === "toggleSkill") {
          if (!skill?.toggleable) throw new RequestError(409, "This skill cannot be switched here.", "skill_not_toggleable");
          await setSkillActivation(penguinHome, id, !skill.enabled, !skill.enabled ? skill.revision : undefined);
          json(response, { saved: true, ...nextRun() });
          return true;
        }
        if (skill && !skill.editable) {
          throw new RequestError(403, "Only your own skills can be changed or removed.", "skill_protected", { source: skill.source.kind });
        }
        if (update.kind === "skill" && typeof update.name === "string" && typeof update.instructions === "string") {
          const enabled = update.enabled === "on" || update.enabled === "true" || update.enabled === true;
          skillChoice = { id, enabled, revision: skillRevision({ name: update.name.trim(), instructions: update.instructions.trim() }) };
        }
      }
      try { await settings.preferences.save(update, activeWorkspace, config); }
      catch (error) { throw modelSettingsError(error); }
      if (["provider", "removeProvider", "providerModelSettings"].includes(String(update.kind))) {
        changedSelections = selectionChanges(savedDefaults, offeredPreferences(settings.preferences.get(activeWorkspace)).defaults);
      }
      if (skillChoice) await setSkillActivation(penguinHome, skillChoice.id, skillChoice.enabled, skillChoice.revision);
      if (update.kind === "removeSkill" && typeof update.id === "string") await clearSkillActivation(penguinHome, update.id.trim()).catch(() => undefined);
      // Adding a global server while a project is open enables it for that
      // project only; other projects opt in from their capability settings.
      const savedName = typeof update.name === "string" ? update.name.trim() : "";
      if (update.kind === "mcp" && savedName && activeProject?.workspace &&
          settings.preferences.get(activeWorkspace).mcpScopes?.[savedName] === "global") {
        await grantMcpServers(penguinHome, [{ workspace: activeWorkspace, name: savedName }]);
      }
    } finally { ctx.deleting = false; }
    // Window and notification preferences take effect immediately.
    json(response, { saved: true, ...(changedSelections ? { selectionChanges: changedSelections } : {}),
      ...(["appearance", "composer", "notifications", "utilityModel"].includes(String(update.kind)) ? {} : nextRun()) });
    return true;
  }
  return false;
}

export async function handleTrustRoute(request: IncomingMessage, response: ServerResponse, url: URL,
  ctx: ProjectRouteContext): Promise<boolean> {
  const { penguinHome, activeWorkspace, nextRun, sessionById, requireProject, trustView, permissionView } = ctx;
  const { pathname, searchParams } = url;
  if (pathname === "/api/trust/review" && (request.method === "GET" || request.method === "POST")) {
    await handleTrustReview(request, response, searchParams, ctx);
    return true;
  }
  if (pathname === "/api/trust" && (request.method === "GET" || request.method === "PATCH")) {
    if (request.method === "GET") {
      const requestedProject = searchParams.get("projectId");
      const requestedPath = searchParams.get("path");
      let target = activeWorkspace;
      if (requestedProject !== null) {
        const project = requireProject(requestedProject);
        if (!project.workspace) throw new RequestError(400, "This project has no folder.", "no_workspace");
        target = project.workspace;
      } else if (requestedPath !== null) {
        try { target = await normalizeTrustTarget(requestedPath); }
        catch (error) { throw trustError(error); }
      }
      json(response, await trustView(target));
      return true;
    }
    const input = await bodyOf(request);
    if (typeof input.trusted !== "boolean") throw new RequestError(400, "Set trusted to true or false.", "invalid_trust");
    if ((input.projectId === undefined) === (input.path === undefined)) {
      throw new RequestError(400, "Choose a project or a folder path.", "invalid_trust");
    }
    let folder: string;
    if (input.projectId !== undefined) {
      if (typeof input.projectId !== "string") throw new RequestError(400, "Invalid project ID.");
      const project = requireProject(input.projectId);
      if (!project.workspace) throw new RequestError(400, "This project has no folder.", "no_workspace");
      folder = project.workspace;
    } else folder = input.path as string;
    // Trust runs repository hooks, MCP servers and provider routing: granting it is an explicit decision.
    if (input.trusted && input.confirm !== true) {
      throw new RequestError(400, "Confirm that you trust this folder before enabling project settings.", "trust_unconfirmed");
    }
    let target: string;
    let changed: boolean;
    try {
      target = await normalizeTrustTarget(folder, input.trusted);
      const known = input.trusted && (await projectTrust(penguinHome, target, { env: {} })).trusted;
      const before = (await readTrustedProjects(penguinHome)).map((item) => item.path);
      const after = (await setProjectTrust(penguinHome, target, input.trusted)).map((item) => item.path);
      changed = input.trusted ? !before.includes(target) : before.length !== after.length;
      // A new decision covers what the folder contains now. Trusting it again does not: changes since then have their review.
      if (!input.trusted) await forgetTrust(penguinHome, target);
      else if (!known) await recordTrust({ penguinHome, workspace: target, trust: await projectTrust(penguinHome, target, { env: {} }) });
    } catch (error) { throw trustError(error); }
    // Runs read configuration when they start: the change applies from each conversation's next run.
    // Revoking a folder that is trusted through a parent (`source: "parent"`) leaves it trusted.
    json(response, { ...await trustView(target), changed, ...nextRun() });
    return true;
  }
  if (pathname === "/api/permissions" && request.method === "GET") {
    const sessionId = searchParams.get("session") ?? searchParams.get("sessionId");
    const session = sessionId ? await sessionById(sessionId) : undefined;
    json(response, await permissionView(session, searchParams.get("projectId") ?? undefined));
    return true;
  }
  return false;
}

export async function handleAppearanceRoute(request: IncomingMessage, response: ServerResponse, url: URL,
  ctx: AppearanceRouteContext): Promise<boolean> {
  const { wallpaper, shortcuts, exclusive } = ctx;
  const { pathname } = url;
  if (pathname === "/api/wallpaper/image" && request.method === "GET") {
    const stored = await wallpaper.image();
    if (!stored) throw new RequestError(404, "No wallpaper is set.", "not_found");
    // Only a checked image type, never sniffed, inert if navigated to.
    response.writeHead(200, { "Content-Type": stored.type, "Content-Length": stored.image.length, "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; sandbox", "Cross-Origin-Resource-Policy": "same-origin", "Cache-Control": "no-cache" });
    response.end(stored.image);
    return true;
  }
  if (pathname === "/api/shortcuts") {
    if (request.method === "GET") { json(response, { bindings: await shortcuts.get() }); return true; }
    if (request.method === "PUT") {
      const input = await bodyOf(request, 64);
      json(response, { bindings: await exclusive(() => shortcuts.set(input.bindings)) });
      return true;
    }
  }
  if (pathname === "/api/wallpaper") {
    if (request.method === "GET") { json(response, { wallpaper: await wallpaper.get() }); return true; }
    if (request.method === "PUT") {
      const input = await bodyOf(request, WALLPAPER_LIMITS.inputBytes / 1024);
      json(response, { wallpaper: await exclusive(() => wallpaper.set(input.input)) });
      return true;
    }
    if (request.method === "PATCH") {
      const input = await bodyOf(request);
      json(response, { wallpaper: await exclusive(() => wallpaper.update(input)) });
      return true;
    }
    if (request.method === "DELETE") {
      await exclusive(() => wallpaper.remove());
      json(response, { wallpaper: null });
      return true;
    }
  }
  return false;
}
