// PENGUIN: Contracts between the desktop server and its host (Electron, the browser launcher, tests): start options, notifications,
// the workbench browser and the stored preferences.
//
// Types only: this module emits no code and imports no other part of the server. server.ts re-exports all of it. The server's own
// modules import these types from here, never from server.ts.
import type { BrowserBindOptions, BrowserRunHost } from "../browser/agent.js";
import type { HookDef, PenguinConfig, SkillConfig } from "../config/index.js";
import type { DictationServiceOptions } from "../dictation/service.js";
import type { OAuthTokens } from "../mcp/oauth.js";
import type { CloneImpl } from "../plugins/installer.js";
import type { SourceReference } from "../sources.js";
import type { ProviderProfile } from "./providers.js";
import type { subscriptionLimits } from "./subscription-limits.js";
import type { ThemePalette } from "./theme.js";

/** A desktop notification the host may show (Electron: only while the window is not focused). */
export interface DesktopNotification {
  silent: boolean;
  kind: "approval" | "finished" | "failed";
  runId: string;
  sessionId: string | null;
  projectId: string | null;
  title: string;
  /** Never contains request arguments: tool names and run labels only. */
  body: string;
}

export interface DesktopOptions {
  subscriptionLimits?: typeof subscriptionLimits;
  cwd?: string;
  /**
   * The hidden scratch folder the launcher opens when no project was chosen
   * (Electron). It stays a usable project, but onboarding does not count it as
   * a chosen project, so /api/bootstrap can report `firstRun`.
   */
  scratchWorkspace?: string;
  profile?: string;
  /** Trust every workspace, like PENGUIN_TRUST_PROJECT=1. Per-folder trust lives in PENGUIN_HOME/trusted-projects.json. */
  trustProject?: boolean;
  /**
   * How long a run continues after its last client stream closed, so a
   * reloaded renderer can reattach (GET /api/runs/:id/events). 0 stops the run
   * as soon as its stream closes. Default RUN_LIMITS.detachGraceMs.
   */
  detachGraceMs?: number;
  /** Approval requests and finished runs, for OS notifications. Must not throw. */
  notify?: (note: DesktopNotification) => void;
  openWorkspaceFolder?: (directory: string) => Promise<void>;
  /** Open an authorization URL in the user's browser. */
  openExternal?: (url: string) => Promise<void>;
  /**
   * The workbench browser (Electron only). Returns undefined until the window
   * has created it. A BrowserPool (`concurrent: true`) gives each concurrent
   * native run its own slot; a single BrowserAgent serves one run at a time.
   * See src/desktop/BROWSER_AGENT_CONTRACT.md.
   */
  browser?: () => DesktopBrowser | undefined;
  /** Concurrent runs per window (default RUN_LIMITS.perWindow; 1-8). */
  runLimit?: number;
  /** Plugin installation overrides (tests): a clone stand-in and the Claude Code home to import from. */
  pluginInstaller?: { cloneImpl?: CloneImpl; claudeHome?: string };
  /** Other speech models or another speech worker (tests). */
  dictation?: Omit<DictationServiceOptions, "penguinHome">;
  preferences?: {
    get(workspace?: string): DesktopPreferences;
    save(update: Record<string, unknown>, workspace: string, config?: PenguinConfig): Promise<void>;
    key(id: string): Promise<string | undefined>;
    keyStorage(): boolean;
    mcpAuthToken(serverName: string, workspace?: string): Promise<string | undefined>;
    mcpOAuth?(serverName: string, workspace?: string): Promise<OAuthTokens | undefined>;
    saveMcpOAuth?(serverName: string, tokens: OAuthTokens | null, workspace?: string): Promise<void>;
  };
}

/** A run's handle on the workbench browser; pooled hosts also learn the run's conversation. */
export type DesktopBrowserHost = BrowserRunHost & { setSession?(sessionId: string | null, label?: string): void };

/** The workbench browser as startDesktop sees it: a BrowserPool or a legacy single BrowserAgent. */
export type DesktopBrowser =
  | { readonly concurrent: true;
    bind(runId: string, options?: BrowserBindOptions & { sessionId?: string | null; projectId?: string | null; label?: string }): DesktopBrowserHost | undefined }
  | { readonly concurrent?: false; bind(runId: string, options?: BrowserBindOptions): BrowserRunHost };

export interface UtilityModelPreference {
  provider: string;
  model: string;
  autoTitle?: boolean;
  handoffSummary?: boolean;
}

export interface DesktopPreferences {
  providers?: ProviderProfile[];
  defaults?: { provider?: string; model?: string; fallbacks?: Array<{ provider: string; model: string }>; utilityModel?: UtilityModelPreference | null; permission?: string; permissionPreset?: string; sandbox?: string; maxTurns?: string; autoContinue?: string; enterToSend?: boolean; duringRunMode?: "queue" | "steer"; queueAfterRun?: boolean; notifyApprovals?: boolean; notifyFinishedRuns?: boolean; approvalSound?: boolean };
  /** Electron only: keep running in the tray and start at login (see src/electron/background.ts). */
  background?: { keepRunning: boolean; startAtLogin: boolean; startAtLoginAvailable?: boolean; trayAvailable?: boolean };
  appearance?: { theme: "system" | "light" | "dark"; accent: "green" | "blue" | "purple" | "orange" | "rose" | "lime" | "coral"; density?: "normal" | "compact"; systemColor?: "penguin" | "slate" | "ocean" | "sand" | "grove" | "clay"; palette?: ThemePalette };
  /** Desktop MCP servers this workspace sees: global ones plus legacy workspace-bound ones. */
  mcp?: Record<string, NonNullable<PenguinConfig["mcpServers"]>[string]>;
  /**
   * Where each `mcp` entry lives. `global` servers are opt-in per project.
   * Absent (older stores): every entry is treated as `project`, active by default as before.
   */
  mcpScopes?: Record<string, "global" | "project">;
  skills?: SkillConfig[];
  /** The user's hooks for all projects. They add to penguin.json, project and plugin hooks. */
  hooks?: HookDef[];
  activeProjectId?: string;
  projects?: Array<{ id?: string; path?: string; workspace?: string | null; name: string; sources: SourceReference[] }>;
}
