// Contracts of the run routes: what the server passes in, what a run request asks for and what the parts of a run share.
// Types only: this module emits no code. It is the only one of the run route modules that names types of server.ts.
import type { PenguinConfig } from "../config/index.js";
import type { ProviderToolCall } from "../llm/provider.js";
import type { MemoryFileManager } from "../memory/filesystem.js";
import type { InstalledPlugin, PluginRegistry } from "../plugins/index.js";
import type { AgentRuntime } from "../runtime/agent.js";
import type { readRuntimeSettings } from "../runtime/settings.js";
import type { ChatSettings, runtimeLink, Session } from "../sessions/index.js";
import type { SourceReference } from "../sources.js";
import type { SubagentTranscriptStore } from "../subagents/transcript.js";
import type { Artifact, ArtifactStore } from "./artifacts.js";
import type { ChatCommand } from "./chat.js";
import type { MemoryDraft, MemoryDraftStore } from "./memory-drafts.js";
import type { OrchestratorRegistry, RunOrchestrator } from "./orchestrator.js";
import type { WorkspacePreview } from "./preview-server.js";
import type { DesktopProject } from "./projects-api.js";
import type { RunRegistry, RunSlot } from "./run-registry.js";
import type { prepareRuntimeMcp } from "./runtime-mcp.js";
import type { planRuntimeTurn } from "./runtime-plan.js";
import type { SecretVault } from "./secret-vault.js";
import type { DesktopBrowser, DesktopBrowserHost, DesktopNotification, DesktopPreferences } from "./server.js";
import type { StdioMcpProxyRegistry } from "./stdio-mcp-proxy.js";
import type { TurnCheckpointStore, WorkbenchScope } from "./workbench.js";

// ---- Server ---------------------------------------------------------------------

export interface RunRouteContext {
  settings: {
    browser?: () => DesktopBrowser | undefined;
    preferences?: { key(id: string): Promise<string | undefined> };
  };
  /** The server's own `127.0.0.1:port`, for the loopback MCP endpoints. */
  host: string;
  penguinHome: string;
  selectedProjectId?: string;
  /** How long a run continues after its last client stream closed. */
  detachGraceMs: number;
  pluginRegistry: PluginRegistry;
  runs: RunRegistry;
  /** Plugins loaded by each active run. Their files must stay on disk until it ends. */
  runPlugins: Map<string, ReadonlySet<string>>;
  preview: WorkspacePreview;
  artifactStore: ArtifactStore;
  memoryDrafts: MemoryDraftStore;
  subagentTranscripts: SubagentTranscriptStore;
  turnCheckpoints: TurnCheckpointStore;
  orchestrators: OrchestratorRegistry;
  secretVault: SecretVault;
  stdioMcpProxies: StdioMcpProxyRegistry;
  /** The window's flag for short exclusive operations. Reads and writes reach the server's own flag. */
  deleting: boolean;
  /** The run that holds a single (non-pooled) workbench browser. Reads and writes reach the server's own value. */
  browserOwner: string | undefined;
  /** Throws 409 while an exclusive operation or a run of this conversation is active. */
  sessionGuard(sessionId: string): void;
  sessionById(id: string): Promise<Session>;
  /** Takes the conversation's run lease; the result releases it. */
  claimSession(sessionId: string, runId: string): Promise<() => Promise<void>>;
  projectState(): { selectedProjectId?: string };
  /** `runPrefs` offers only enabled models, plus the one the chat already selected; `savedPrefs` has all of them. */
  chatContext(requestedProject: unknown, session?: Session): {
    project: DesktopProject; projectId: string; runWorkspace: string; runPrefs: DesktopPreferences; savedPrefs: DesktopPreferences;
  };
  chatConfig(runWorkspace: string, runPrefs: DesktopPreferences): Promise<PenguinConfig>;
  desktopOverrides(runPrefs: DesktopPreferences): Partial<PenguinConfig>;
  workbenchContext(projectParam: string | null, requireActive?: boolean, sessionParam?: unknown): Promise<{ scope: WorkbenchScope }>;
  trustFor(workspace: string): Promise<boolean>;
  settingsTrusted(workspace: string): Promise<boolean>;
  /** Refuses while changed project settings wait for a review (409 trust_review_required). */
  assertReviewed(workspace: string): Promise<void>;
  /** CLI flags of a native run in this workspace. */
  runFlags(target: string): Promise<string[]>;
  /** Runs one Git write after the previous one of the same repository folder. */
  serialGitWrite<T>(folder: string, write: () => Promise<T>): Promise<T>;
  memoryForProject(project: DesktopProject, fallbackWorkspace?: string): { manager: MemoryFileManager };
  commandsFor(runWorkspace: string, runPrefs: DesktopPreferences): Promise<ChatCommand[]>;
  /** Runs a built-in slash command that needs no model turn. */
  nativeCommand(name: string, args: string, session: Session | undefined, runWorkspace: string, runPrefs: DesktopPreferences,
    hints: Record<string, unknown>): Promise<object>;
  inventoryFor(config: PenguinConfig, plugins: InstalledPlugin[], cwd: string, preferences: DesktopPreferences): Promise<{
    activeIds(runtime: AgentRuntime): Promise<Set<string>>;
  }>;
  runtimeMcp(runtime: AgentRuntime, ids: Set<string>, cwd: string, servers: PenguinConfig["mcpServers"],
    unavailable: (name: string) => void): ReturnType<typeof prepareRuntimeMcp>;
  /** The preview's workspace scope; stops a preview of another project or folder first. */
  previewScope(projectId: string, sessionId?: unknown): Promise<WorkbenchScope>;
  stopPreview(): Promise<void>;
  /** Sends an event to every workbench event stream of a project. */
  broadcast(projectId: string | undefined, event: object): void;
  artifactEvent(sessionId: string, action: "created" | "updated" | "removed", artifact: Partial<Artifact> & { id: string }): object;
  draftEvent(action: "proposed" | "accepted" | "dismissed", draft: MemoryDraft): object;
  /** Shows an OS notification if the user's settings allow it. */
  notify(note: Omit<DesktopNotification, "silent">): void;
}

// ---- Request --------------------------------------------------------------------

/** What a run answers, with the slash command or plugin mention of the prompt resolved. */
export interface RunMessage {
  /** Empty while a saved message is answered again. */
  prompt: string;
  command?: { name: string; skillId?: string };
  /** Text after a skill's slash command or plugin mention. */
  commandArgs?: string;
  messageAttachments: SourceReference[];
  /** `/subagent <name> <task>`: the helper the run starts with. */
  initialTool?: ProviderToolCall;
  /** Answers the saved conversation as it is, without a new user message. */
  continueSession: boolean;
  /** `/plan` or `/review`, also when such a turn is continued. */
  readOnlyCommand: boolean;
}

/** A validated run request: what runs, where, and with which settings. */
export interface RunPlan {
  /** `/api/run`, `/api/sessions/:id/regenerate`, `/api/tool` or `/api/tools`. */
  pathname: string;
  /** False for the two tool routes. */
  isChatRun: boolean;
  /** As the client sent it. The registry validates it. */
  clientRequestId: unknown;
  message: RunMessage;
  /** Attachments of the chat, its history and this message, each path once. */
  attachments: SourceReference[];

  // Conversation and runtime
  requestedSession?: Session;
  /** The chat's settings, or those of the new segment after a handoff. */
  savedChat: ChatSettings;
  /** The chat's runtime segment when the request was read. */
  savedRuntime?: ReturnType<typeof runtimeLink>;
  runtime: AgentRuntime;
  /** The runtime that hands the chat over to `runtime` in this turn. */
  handoffFrom?: AgentRuntime["id"];
  handoffSettings?: ChatSettings;
  /** Event index of the answer to generate again. */
  regenerateAt?: number;

  // Project and configuration
  project: DesktopProject;
  projectId: string;
  runWorkspace: string;
  /** The user trusts `runWorkspace`, read once for the whole run: a change applies from the next run. */
  trusted: boolean;
  runPrefs: DesktopPreferences;
  savedPrefs: DesktopPreferences;
  config: PenguinConfig;
  runSettings: ReturnType<typeof readRuntimeSettings>;
  plugins: InstalledPlugin[];
  runMemory: { manager: MemoryFileManager };
  /** What each runtime could use when the run was planned. A later change applies to the next run. */
  capabilitiesOf(runtime: AgentRuntime): Set<string>;
  /** The capabilities of `runtime`. */
  capabilityIds: Set<string>;

  // Turn
  /** Model, permissions and CLI arguments. */
  turn: Awaited<ReturnType<typeof planRuntimeTurn>>;
  /** The reasoning effort was chosen with this request and is saved on the chat. */
  persistReasoning: boolean;
  /** Helper agents the client allows. Absent: all of them. */
  agents?: string[];
  /** The call of `/api/tool`. */
  tool?: ProviderToolCall;
  /** The server `/api/tools` checks. */
  mcpProbe?: string;
}

// ---- Run ------------------------------------------------------------------------

/** A registered run, shared by its parts from registration to cleanup. */
export interface ActiveRun {
  readonly id: string;
  readonly ctx: RunRouteContext;
  readonly plan: RunPlan;
  /** The registry's entry: conversation, approvals, guidance, helpers and event log. */
  readonly slot: RunSlot;
  /** Aborts when the run is stopped. */
  readonly signal: AbortSignal;
  /** Every secret value the run has seen. The runtime turn reads this same array, so values added later are scrubbed too. */
  readonly knownSecrets: string[];
  /** Set once the run can delegate. */
  orchestrator?: RunOrchestrator;
  /** Sends an event to the run's streams. `stored` replaces `data` in the copy kept for replay. Returns the sequence number. */
  send(type: string, data?: unknown, stored?: unknown): number;
  /** Removes the run's known secrets and general secret patterns. */
  scrub(text: string): string;
  /** Adds known secrets, for this run and for its delegates. */
  addSecrets(values: readonly string[]): void;
}

/** The workbench browser as one run got it. */
export interface RunBrowser {
  host?: DesktopBrowserHost;
  /** Why there is no `host`. */
  reason: string | null;
  /** Names the run's slot in the browser. */
  label: string;
}
