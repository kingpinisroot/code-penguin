// PENGUIN: What the server of one desktop window keeps while it runs: the launch workspace, trust, the effective configuration,
// the runs and what they block, conversations by ID, and the stores behind the routes.
//
// There is one per server start. It knows no HTTP request, and it imports no other part of the server but the types.
import { randomBytes } from "node:crypto";
import { open as openFile, readdir, stat } from "node:fs/promises";
import path from "node:path";
import { claimSessionRun } from "../application/sessionRunLease.js";
import { penguinHomeFromEnv, workspaceFromFlags } from "../cli.js";
import { loadConfig, loadHookLayers, projectTrust, trustFromEnvironment, type PenguinConfig } from "../config/index.js";
import { checkTrust, type TrustCheck, type TrustReview, type TrustSubject } from "../config/trust-review.js";
import { DictationService } from "../dictation/service.js";
import { PluginRegistry } from "../plugins/index.js";
import { hookSources, type HookSource } from "../runtime/capabilities.js";
import { removeLeftovers } from "../sandbox/stand-ins.js";
import { DEFAULT_SESSIONS_DIR_NAME, loadSession } from "../sessions/index.js";
import { migrateSkillActivation, readSkillActivation } from "../skills/activation.js";
import { SubagentTranscriptStore } from "../subagents/transcript.js";
import { ArtifactStore } from "./artifacts.js";
import { ThemeStore } from "./catalog.js";
import { MemoryDraftStore } from "./memory-drafts.js";
import { OrchestratorRegistry } from "./orchestrator.js";
import { prunePastedImages } from "./pasted-images.js";
import { notificationDefaults, ONBOARDING_SCAN, projectList } from "./projects-api.js";
import { RequestError } from "./request.js";
import { RUN_LIMITS, RunRegistry } from "./run-registry.js";
import { SecretVault } from "./secret-vault.js";
import type { DesktopNotification, DesktopOptions, DesktopPreferences } from "./server-types.js";
import { ShortcutStore } from "./shortcuts.js";
import { SidechatManager, SidechatStore } from "./sidechat.js";
import { desktopSkills } from "./skill-catalog.js";
import { StdioMcpProxyRegistry } from "./stdio-mcp-proxy.js";
import { TerminalManager } from "./terminals.js";
import { UiStateStore } from "./ui-state.js";
import { WallpaperStore } from "./wallpaper.js";
import { TurnCheckpointStore } from "./workbench.js";
import { worktreeOwner } from "./worktrees.js";

/** What changes while the window runs. Every part of the server reads and writes this one object. */
interface WindowState {
  /** The server's own `127.0.0.1:port`. Set once it listens. */
  host: string;
  /** The run that holds a single (non-pooled) workbench browser, if any. */
  browserOwner: string | undefined;
  /**
   * Short exclusive operations (deletion, configuration writes) hold this flag.
   * Configuration writes wait for each other, never for a run: a run captures
   * its configuration when it starts, so a change applies from the next run.
   */
  deleting: boolean;
  /** Plugin inspections running in this window. */
  activeMarketplaceInspects: number;
}

/** The window as the other parts of the server see it. */
export type DesktopWindow = Awaited<ReturnType<typeof createDesktopWindow>>;

function reviewMessage({ reason, fileCount }: TrustReview): string {
  if (reason === "too_many_files" || reason === "unreadable") {
    return `This project's hooks, skills and settings ${reason === "unreadable" ? "cannot be read" : "are too many files to compare"}, so Code Penguin ` +
      "cannot tell whether they changed since you trusted it. Remove what does not belong there, or stop trusting the project to run without them.";
  }
  const files = fileCount === 1 ? "1 file" : `${fileCount} files`;
  return `${reason === "changed" ? "This project's hooks, tools or permission settings changed since you trusted it"
    : "This project's hooks, tools or permission settings may have changed since you trusted it"} (${files}). Review them before the next run.`;
}

export async function createDesktopWindow(settings: DesktopOptions) {
  const workspace = workspaceFromFlags(settings.cwd ? { cwd: settings.cwd } : {});
  if (!(await stat(workspace)).isDirectory()) throw new Error(`Workspace is not a directory: ${workspace}`);
  const penguinHome = penguinHomeFromEnv();
  const pluginRegistry = new PluginRegistry(penguinHome);
  // Fold legacy per-workspace skill choices into the global store once.
  await migrateSkillActivation(penguinHome).catch(() => undefined);
  // Expired pasted images (src/desktop/pasted-images.ts); never blocks startup.
  void prunePastedImages().catch(() => undefined);
  void removeLeftovers().catch(() => undefined);
  const scope = { workspace, penguinHome };
  const sharedFlags = ["--json"];
  if (settings.profile) sharedFlags.push(`--profile=${settings.profile}`);
  /** Trust forced for every workspace: the launcher option or PENGUIN_TRUST_PROJECT. */
  const trustForced = () => Boolean(settings.trustProject) || trustFromEnvironment();
  /**
   * A chat worktree takes trust, preferences and configuration choices from its project folder.
   * Other folders answer for themselves.
   */
  const projectFolderOf = (target: string) => {
    const owner = worktreeOwner(target);
    if (!owner) return target;
    const prefs = settings.preferences?.get(workspace) ?? {};
    return projectList(prefs, workspace).find((item) => item.id === owner.projectId)?.workspace ?? target;
  };
  const prefsAt = (target: string) => settings.preferences?.get(projectFolderOf(target));
  /** Effective trust of one workspace: forced, or its folder (or a parent) is on the persistent trust list. */
  const trustState = (target: string) => projectTrust(penguinHome, projectFolderOf(target), { forced: Boolean(settings.trustProject) });
  const trustFor = async (target: string) => (await trustState(target).catch(() => undefined))?.trusted ?? trustForced();
  const trustSubject = async (target: string): Promise<TrustSubject> => ({ penguinHome, workspace: target, trust: await trustState(target) });
  /**
   * Whether a workspace's own settings, hooks, skills and MCP servers apply now: it is trusted, and they are the ones the
   * user approved (src/config/trust-review.ts). `trustFor` answers for the folder alone, for what the user does by hand.
   */
  const settingsTrust = async (target: string): Promise<TrustCheck & { trusted: boolean }> => {
    const subject = await trustSubject(target).catch(() => undefined);
    if (!subject) return { trusted: trustForced(), held: [] };
    const check = await checkTrust(subject);
    return { ...check, trusted: subject.trust.trusted && !check.review };
  };
  const settingsTrusted = async (target: string) => (await settingsTrust(target)).trusted;
  /** Refuses to start an agent while changed project settings wait for the user's review. Returns `settingsTrusted` of the same moment. */
  const assertReviewed = async (target: string): Promise<boolean> => {
    const { review, trusted } = await settingsTrust(target);
    if (review) throw new RequestError(409, reviewMessage(review), "trust_review_required", { review: { ...review, files: review.files.slice(0, 20) } });
    return trusted;
  };
  /** CLI flags of a native run in `target`; trust is decided per workspace. */
  const runFlags = async (target: string) => (await settingsTrusted(target)) ? [...sharedFlags, "--trust-project"] : sharedFlags;
  const detachGraceMs = Math.max(0, Math.floor(settings.detachGraceMs ?? RUN_LIMITS.detachGraceMs));
  const notify = (note: Omit<DesktopNotification, "silent">) => {
    if (!settings.notify) return;
    let stored: DesktopPreferences["defaults"];
    // Unreadable preferences fall back to the defaults: notifications stay on.
    try { stored = settings.preferences?.get(workspace).defaults; } catch { stored = undefined; }
    try {
      const defaults = notificationDefaults(stored);
      const approval = note.kind === "approval";
      if (approval ? defaults.notifyApprovals : defaults.notifyFinishedRuns) {
        settings.notify({ ...note, silent: !approval || !defaults.approvalSound });
      }
    } catch { /* notifications never break a run */ }
  };
  const scratchWorkspace = settings.scratchWorkspace ? path.resolve(settings.scratchWorkspace) : undefined;
  /** Whether a project folder is the launcher's scratch workspace (never a chosen project for onboarding). */
  const isScratch = (target: string | null | undefined) => Boolean(scratchWorkspace && target && path.resolve(target) === scratchWorkspace);
  let firstMessageSeen = false;
  /**
   * Whether any conversation holds a user message: a bounded scan of the
   * newest session files' heads. A positive answer is kept for the server's
   * lifetime; it cannot become false again.
   */
  const firstMessageSent = async () => {
    if (firstMessageSeen) return true;
    const directory = path.join(penguinHome, DEFAULT_SESSIONS_DIR_NAME);
    const names = (await readdir(directory).catch(() => [] as string[]))
      .filter((name) => /^[a-z0-9][a-z0-9-]{0,127}\.jsonl$/i.test(name)).sort().reverse().slice(0, ONBOARDING_SCAN.sessions);
    const buffer = Buffer.alloc(ONBOARDING_SCAN.bytes);
    for (const name of names) {
      const handle = await openFile(path.join(directory, name), "r").catch(() => undefined);
      if (!handle) continue;
      try {
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
        if (buffer.subarray(0, bytesRead).includes('"type":"user"')) return (firstMessageSeen = true);
      } catch { /* unreadable: skip */ }
      finally { await handle.close().catch(() => undefined); }
    }
    return false;
  };

  /**
   * Short-lived results shared by consecutive search requests (configuration,
   * command catalog, integration inventory), so typing in the palette does not
   * re-resolve them on every keystroke. Failed loads are not cached.
   */
  const briefCache = new Map<string, { expires: number; value: Promise<unknown> }>();
  const cachedBriefly = <T>(key: string, load: () => Promise<T>, ttlMs = 5_000): Promise<T> => {
    const now = Date.now();
    const hit = briefCache.get(key);
    if (hit && hit.expires > now) return hit.value as Promise<T>;
    if (!hit && briefCache.size >= 32) {
      for (const [stale, entry] of briefCache) if (entry.expires <= now) briefCache.delete(stale);
      if (briefCache.size >= 32) briefCache.delete(briefCache.keys().next().value!);
    }
    const entry = { expires: now + ttlMs, value: load() as Promise<unknown> };
    entry.value.catch(() => { if (briefCache.get(key) === entry) briefCache.delete(key); });
    briefCache.set(key, entry);
    return entry.value as Promise<T>;
  };
  const token = randomBytes(32).toString("hex");
  const state: WindowState = { host: "", browserOwner: undefined, deleting: false, activeMarketplaceInspects: 0 };
  /**
   * The window's concurrent runs, one per conversation at most. See
   * src/desktop/CONCURRENT_RUNS_CONTRACT.md.
   */
  const runs = new RunRegistry(Math.min(8, Math.max(1, Math.floor(settings.runLimit ?? RUN_LIMITS.perWindow))));
  const operationGuard = () => {
    if (state.deleting) throw new RequestError(409, "Wait for the current operation to finish.", "busy");
  };
  /** Short exclusive writes; they do not wait for runs. */
  const exclusive = async <T>(action: () => Promise<T>) => {
    operationGuard();
    state.deleting = true;
    try { return await action(); } finally { state.deleting = false; }
  };
  /** Added to configuration responses: active runs keep the configuration they started with. */
  const nextRun = () => ({ appliesFrom: "next_run" as const, activeRuns: runs.size });
  /** Plugins loaded by each active run. Their files must stay on disk until it ends. */
  const runPlugins = new Map<string, ReadonlySet<string>>();
  /** Moving or removing a project waits for that project's own runs. */
  const projectGuard = (projectId: string, message: string) => {
    const held = runs.list().filter((run) => run.projectId === projectId);
    if (held.length) throw new RequestError(409, message, "busy", { runs: held.map(({ id }) => id) });
  };
  /** Conversation-scoped writes only wait for that conversation's run. */
  const sessionGuard = (sessionId: string) => {
    if (state.deleting) throw new RequestError(409, "Wait for the current operation to finish.", "busy");
    const holder = runs.bySession(sessionId);
    if (holder) throw new RequestError(409, "This conversation has an active run.", "session_busy", { runId: holder.id });
  };
  const sessionById = async (id: string) => {
    if (!/^[a-z0-9][a-z0-9-]{0,127}$/i.test(id)) throw new RequestError(400, "Invalid session ID.");
    const session = await loadSession({ id, penguinHome }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") throw new RequestError(404, "Session not found.");
      throw error;
    });
    return session;
  };
  const claimSession = async (sessionId: string, runId: string) => {
    // In-window conflicts first, then the cross-process lease.
    runs.attachSession(runId, sessionId);
    const lease = await claimSessionRun(penguinHome, sessionId, runId);
    if (!lease.acquired) throw new RequestError(409, "This session already has an active run.", "session_busy");
    return lease.release;
  };
  /**
   * Stop the runs that hold one of `sessionIds` and wait until each has fully
   * finished: tools returned, final events written, lease released. Runs of
   * other conversations continue. Then run `action` exclusively.
   */
  const stopRunThen = async <T>(sessionIds: readonly string[], action: () => Promise<T>, timeoutMs = 30_000): Promise<T> => {
    await runs.stopSessions(sessionIds, timeoutMs);
    if (state.deleting || sessionIds.some((id) => runs.bySession(id))) {
      throw new RequestError(409, "Wait for the current operation to finish.", "busy");
    }
    state.deleting = true;
    try { return await action(); } finally { state.deleting = false; }
  };

  // Desktop skills and hooks no longer replace the configured lists; chatConfig
  // merges them (see SKILLS_CONTRACT.md), so overrides carry neither.
  const desktopOverrides = (runPrefs: DesktopPreferences): Partial<PenguinConfig> => ({
    sandbox: { network: "host", allowExternalMcp: true },
    ...(runPrefs.mcp ? { mcpServers: runPrefs.mcp } : {}),
  });
  /** Hooks of every user-controlled source, including a project's that are held back until it is trusted. */
  const hooksFor = async (runWorkspace: string, runPrefs: DesktopPreferences, trusted?: boolean): Promise<HookSource[]> =>
    hookSources(await loadHookLayers(runWorkspace, penguinHome, settings.profile), runPrefs.hooks, trusted ?? await settingsTrusted(runWorkspace));
  /** Configuration before the desktop's own skills are merged in (built-ins or penguin.json). */
  const baseConfig = async (runWorkspace: string, runPrefs: DesktopPreferences) => {
    const { trusted: trustProject, held: heldProjectSettings } = await settingsTrust(runWorkspace);
    const [config, hooks] = await Promise.all([loadConfig({
      workspace: runWorkspace, penguinHome, profile: settings.profile, trustProject, heldProjectSettings, overrides: desktopOverrides(runPrefs),
    }), hooksFor(runWorkspace, runPrefs, trustProject)]);
    return { ...config, hooks: hooks.filter(({ trusted }) => trusted !== false).map(({ hook }) => hook) };
  };
  const skillActivation = () => readSkillActivation(penguinHome).catch(() => undefined);
  /** Effective configuration: user skills hide same-ID configured ones; global choices set `enabled`. */
  const chatConfig = async (runWorkspace: string, runPrefs: DesktopPreferences) => {
    const [config, activation] = await Promise.all([baseConfig(runWorkspace, runPrefs), skillActivation()]);
    return { ...config, skills: desktopSkills(config.skills, runPrefs.skills, activation) };
  };
  const projectState = () => {
    const prefs = settings.preferences?.get(workspace) ?? {};
    const projects = projectList(prefs, workspace);
    const selectedProjectId = projects.some((item) => item.id === prefs.activeProjectId)
      ? prefs.activeProjectId!
      : projects.find((item) => item.workspace === workspace)?.id ?? projects[0]?.id;
    return { prefs, projects, selectedProjectId };
  };

  // Sidechats run beside the main run slot; see SIDECHAT_CONTRACT.md.
  const sidechatStore = new SidechatStore(penguinHome);
  const sidechats = new SidechatManager();
  // Conversation artifacts and project memory drafts live in application
  // storage, beside transcripts and project memory, never inside them.
  const artifactStore = new ArtifactStore(penguinHome);
  const subagentTranscripts = new SubagentTranscriptStore(penguinHome);
  // File snapshots of the turns native runs changed (docs/ARCHITECTURE.md, "Turn checkpoints").
  const turnCheckpoints = new TurnCheckpointStore(penguinHome);
  void turnCheckpoints.prune().catch(() => undefined);
  // Per-run bearer tokens for the loopback delegation MCP endpoint.
  const orchestrators = new OrchestratorRegistry();
  // Secrets users enter for agents (request_secret): this process's memory only, per chat.
  const secretVault = new SecretVault();
  // Per-run slots of the loopback proxy that serves shared local MCP servers to ACP runtimes.
  const stdioMcpProxies = new StdioMcpProxyRegistry();
  const memoryDrafts = new MemoryDraftStore(penguinHome);
  // View state per project and the onboarding checklist (PENGUIN_HOME/desktop-ui-state.json).
  const uiState = new UiStateStore(penguinHome);
  const themes = new ThemeStore(penguinHome);
  const wallpaper = new WallpaperStore(penguinHome);
  const shortcuts = new ShortcutStore(penguinHome);
  const terminals = new TerminalManager();
  // Voice input: speech models, the local speech process and its settings (PENGUIN_HOME/speech).
  const dictation = new DictationService({ ...settings.dictation, penguinHome });

  return {
    settings, workspace, penguinHome, scope, token, state, detachGraceMs, notify,
    trustForced, prefsAt, trustState, trustFor, trustSubject, settingsTrust, settingsTrusted, assertReviewed, runFlags, isScratch, firstMessageSent, cachedBriefly,
    runs, runPlugins, operationGuard, exclusive, nextRun, projectGuard, sessionGuard, sessionById, claimSession, stopRunThen,
    desktopOverrides, hooksFor, baseConfig, skillActivation, chatConfig, projectState,
    pluginRegistry, sidechatStore, sidechats, artifactStore, subagentTranscripts, turnCheckpoints, orchestrators, secretVault,
    stdioMcpProxies, memoryDrafts, uiState, themes, wallpaper, shortcuts, terminals, dictation,
  };
}
