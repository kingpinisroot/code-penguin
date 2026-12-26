// PENGUIN: What the project and settings routes get from the server: the context of one request, and a project as the desktop
// keeps it. Types only: this module emits no code.
import type { PenguinConfig } from "../config/index.js";
import type { TrustSubject } from "../config/trust-review.js";
import type { MemoryFileManager } from "../memory/filesystem.js";
import type { InstalledPlugin, PluginRegistry } from "../plugins/index.js";
import type { AgentRuntime } from "../runtime/agent.js";
import type { HookSource, ResolvedCapability } from "../runtime/capabilities.js";
import type { Session } from "../sessions/index.js";
import type { CodexSkill } from "../skills/codex.js";
import type { SourceReference } from "../sources.js";
import type { ThemeStore } from "./catalog.js";
import type { ChatCommand } from "./chat.js";
import type { IntegrationReason, integrationsModel } from "./integrations.js";
import type { MemoryDraftStore } from "./memory-drafts.js";
import type { DesktopPreferences } from "./server-types.js";
import type { ShortcutStore } from "./shortcuts.js";
import type { CatalogSkill } from "./skill-catalog.js";
import type { onboardingProgress, OnboardingState, UiStateStore } from "./ui-state.js";
import type { WallpaperStore } from "./wallpaper.js";

export interface DesktopProject { id: string; name: string; workspace: string | null; sources: SourceReference[] }

/** What the routes read of a project's resolved capabilities. */
interface ProjectInventory {
  discovered: CodexSkill[];
  hooks: HookSource[];
  resolve(runtime: AgentRuntime): Promise<ResolvedCapability[]>;
}

export interface ProjectRouteContext {
  settings: {
    profile?: string;
    openWorkspaceFolder?: (directory: string) => Promise<void>;
    preferences?: {
      get(workspace?: string): DesktopPreferences;
      save(update: Record<string, unknown>, workspace: string, config?: PenguinConfig): Promise<void>;
      keyStorage(): boolean;
    };
  };
  /** The launch workspace. */
  workspace: string;
  penguinHome: string;
  prefs: DesktopPreferences;
  /** `prefs` without disabled models: what a new chat can use. */
  offeredPrefs: DesktopPreferences;
  projects: DesktopProject[];
  selectedProjectId?: string;
  activeProject?: DesktopProject;
  activeWorkspace: string;
  activePrefs: DesktopPreferences;
  pluginRegistry: PluginRegistry;
  memoryDrafts: MemoryDraftStore;
  uiState: UiStateStore;
  themes: ThemeStore;
  /** The window's flag for short exclusive operations. Reads and writes reach the server's own flag. */
  deleting: boolean;
  /** Throws 409 `busy` while an exclusive operation runs. */
  operationGuard(): void;
  /** Throws 409 `busy` with `message` while the project has active runs. */
  projectGuard(projectId: string, message: string): void;
  nextRun(): { appliesFrom: "next_run"; activeRuns: number };
  sessionById(id: string): Promise<Session>;
  requireProject(id: string): DesktopProject;
  memoryForProject(project: DesktopProject): { manager: MemoryFileManager; workspace: string };
  chatContext(requestedProject: unknown, session?: Session): { runWorkspace: string; runPrefs: DesktopPreferences };
  chatConfig(runWorkspace: string, runPrefs: DesktopPreferences): Promise<PenguinConfig>;
  /** The harness configuration, after checking that a desktop MCP server may use this name. */
  mcpNameConfig(name: string): Promise<PenguinConfig>;
  skillCatalogFor(projectId: string | null): Promise<{ skills: CatalogSkill[] }>;
  trustView(target: string): Promise<{ trusted: boolean }>;
  /** A folder with its trust, as the trust review compares it. */
  trustSubject(target: string): Promise<TrustSubject>;
  permissionView(session: Session | undefined, requestedProject?: string): Promise<object>;
  /** Results shared by consecutive search requests for a few seconds. */
  cachedBriefly<T>(key: string, load: () => Promise<T>, ttlMs?: number): Promise<T>;
  /** Cached workspace-relative file paths, without sandbox-denied ones. */
  projectFilePaths(runWorkspace: string, runPrefs: DesktopPreferences, loadedConfig?: PenguinConfig): Promise<string[]>;
  commandsFor(runWorkspace: string, runPrefs: DesktopPreferences, projectId?: string): Promise<ChatCommand[]>;
  inventoryFor(config: PenguinConfig, plugins: InstalledPlugin[], cwd: string, preferences: DesktopPreferences): Promise<ProjectInventory>;
  mcpCredentialState(config: PenguinConfig, runWorkspace: string, runPrefs: DesktopPreferences): Promise<{
    oauthInfo: Map<string, string>; setup: Map<string, IntegrationReason>;
  }>;
  integrationsFor(inventory: ProjectInventory, setup: ReadonlyMap<string, IntegrationReason>): Promise<{
    model: ReturnType<typeof integrationsModel>;
    resolvedByRuntime: Array<{ runtime: AgentRuntime["id"]; entries: ResolvedCapability[] }>;
    activeByRuntime: Record<string, number>;
  }>;
  /** Whether a project folder is the launcher's scratch workspace. */
  isScratch(target: string | null | undefined): boolean;
  onboardingProgressFor(stored: OnboardingState, known?: { config?: PenguinConfig; trusted?: boolean }): Promise<ReturnType<typeof onboardingProgress>>;
  /** Refuses a new choice of a disabled model. */
  assertModelEnabled(prefs: DesktopPreferences, provider: unknown, model: unknown): void;
}

export interface AppearanceRouteContext {
  wallpaper: WallpaperStore;
  shortcuts: ShortcutStore;
  /** Short exclusive writes; they do not wait for runs. */
  exclusive<T>(action: () => Promise<T>): Promise<T>;
}
