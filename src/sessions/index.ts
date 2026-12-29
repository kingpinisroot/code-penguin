// PENGUIN: robust JSONL session store.
// One `<id>.jsonl` per session under <penguinHome>/sessions.
// Line 1 is the session meta; subsequent lines are events. Writes are
// serialized per file (shared write queue and file lock). See ./log.ts for the
// file layout, in-place appends and how full files continue in history
// segments. Secret/env values are never logged.

import type { ExternalRuntimeId, RuntimeConfiguration, RuntimeLink, RuntimeSelection } from "../runtime/agent.js";
import type { ReasoningMode } from "../llm/reasoning.js";
import type { SourceReference } from "../sources.js";
import type { RunEnd } from "./run-end.js";

export { StreamingRedactor, type StreamingRedactorOptions, type StreamingRedactorUpdate } from "./streaming-redactor.js";
export {
  PAYLOAD_OMITTED_KEY,
  PAYLOAD_TRUNCATED_MARKER,
  redactEvent,
  REDACTED_PAYLOAD_LIMITS,
  redactPayload,
  redactPayloadDetailed,
  redactSecretsInString,
  redactStreamingReasoning,
  redactUnknown,
  type RedactedPayload,
} from "./redaction.js";
export {
  chatSettings,
  runtimeLink,
  runtimeSegments,
  sessionPreview,
  sessionWorktree,
  summarizeTokenUsage,
} from "./usage.js";
export {
  exportSessionMarkdown,
  messagesFromEvents,
  runtimeMessages,
  sessionToMessages,
} from "./export.js";
export {
  appendResponseVariant,
  appendRuntimeSegment,
  appendSessionEvent,
  ARTIFACTS_DIR_NAME,
  boundedString,
  boundedToolCalls,
  createSession,
  newSessionId,
  createSessionBranch,
  DEFAULT_SESSIONS_DIR_NAME,
  deleteSession,
  editSessionMessage,
  isResponseAnchor,
  listSessions,
  loadSession,
  patchSessionHeader,
  readSessionHeader,
  recordCheckpointRestore,
  renameSession,
  revertSessionTurn,
  selectResponseVariant,
  sessionHistoryActions,
  setSessionWorktree,
  SIDECHATS_DIR_NAME,
  sliceUtf16Safe,
  SUBAGENT_TRANSCRIPTS_DIR_NAME,
  TURN_CHECKPOINTS_DIR_NAME,
  updateSessionAttachments,
  writeSessionEvents,
} from "./store.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type SessionEventType = "user" | "assistant" | "tool" | "system" | "meta";

export type SessionTitleSource = "default" | "auto" | "user";

export interface ChatSettings {
  goal?: string | null;
  reasoning?: ReasoningMode;
  model?: { provider: string; model: string; connection?: string } | null;
  /** Desktop permission preset chosen for this chat. */
  permissionPreset?: "read-only" | "workspace-write" | "full-access" | "custom";
  compact?: boolean;
  /** The external runtime's model and effort; `null` clears an earlier choice. */
  runtimeSelection?: RuntimeSelection | null;
  runtimeConfiguration?: RuntimeConfiguration;
  /** Focus instructions recorded in compaction markers for this chat. */
  compactFocus?: string | null;
}

/** Paths are bounded; the counts are complete. */
export interface CheckpointRestoreRecord {
  checkpointId: string;
  turnId: string;
  eventIndex: number;
  restored: string[];
  restoredCount: number;
  skipped: Array<{ path: string; reason: string }>;
  skippedCount: number;
}

export interface SessionEvent {
  type: SessionEventType;
  role?: "user" | "assistant" | "tool" | "system";
  content?: string;
  reasoning?: string;
  responseVariant?: { eventIndex: number; id: string };
  variantSelection?: { eventIndex: number; id: string };
  reverted?: "undo" | "discarded";
  command?: { name: string; skillId?: string };
  /** A user message that was queued guidance during a native run. */
  guidance?: { id: string };
  /** A message from Code Penguin with background task results, not from the user. */
  background?: import("../core/guidance.js").BackgroundMarker;
  /** On the event that starts a run: the prompt, or a `meta` event when the run continues without one. */
  runStart?: { sessionId: string };
  /** On the `meta` event that ends a run. Read it through `lastRun` (run-end.ts). */
  runEnd?: RunEnd;
  /** Audit record of files a user restored from a turn checkpoint (`meta` events only). */
  checkpointRestore?: CheckpointRestoreRecord;
  chatSettings?: ChatSettings;
  runtimeSegments?: RuntimeLink[];
  runtimeHandoff?: boolean;
  attachments?: SourceReference[];
  tool_calls?: Array<{
    id?: string;
    name: string;
    args: Record<string, unknown>;
  }>;
  tool_call_id?: string;
  name?: string;
  timestamp: string;
  /** On `tool` events of calls that ran beside others: when the call ended. Its result may have waited for an earlier call's. */
  completedAt?: string;
  [key: string]: unknown;
}

export interface SessionUsage {
  messageCount: number;
  toolCallCount: number;
  totalChars: number;
  lastActivity: string;
}

export interface SessionTokenUsage {
  reported: Record<string, number>;
  estimated: Record<string, number>;
  legacy: Record<string, number>;
  availability: "available" | "unavailable";
}

/**
 * A chat that works in its own Git worktree. `Session.workspace` is then the worktree folder; trust, preferences and
 * configuration resolve through `projectWorkspace`.
 */
export interface SessionWorktree {
  /** Absolute worktree folder; equals Session.workspace. */
  path: string;
  /** Local branch of the worktree. */
  branch: string;
  /** Branch or commit the worktree started from. */
  base: string;
  /** The project folder the worktree belongs to. */
  projectWorkspace: string;
  createdAt: string;
}

/** A stored worktree record, or undefined when the header holds none or a malformed one. */

export interface SessionMeta {
  id: string;
  createdAt: string;
  updatedAt: string;
  workspace: string;
  worktree?: SessionWorktree;
  projectId?: string;
  model: string;
  title?: string;
  titleSource?: SessionTitleSource;
  messageCount: number;
  attachmentCount: number;
  parentSessionId?: string;
  branchType?: "fork" | "edit" | "regenerate";
  branchFromEventIndex?: number;
}

/** Bounded, redacted picker preview kept in the session header. */
export interface SessionPreview {
  firstPrompt?: string;
  lastMessage?: string;
  lastRole?: "user" | "assistant";
}

export interface Session {
  id: string;
  createdAt: string;
  updatedAt: string;
  workspace: string;
  worktree?: SessionWorktree;
  projectId?: string;
  parentSessionId?: string;
  branchType?: "fork" | "edit" | "regenerate";
  branchFromEventIndex?: number;
  model: string;
  title?: string;
  titleSource?: SessionTitleSource;
  attachments: SourceReference[];
  messages: SessionMessage[];
  events: SessionEvent[];
  runtimeSegments: RuntimeLink[];
  usage: SessionUsage;
  /** Internal: absolute path of the session file. */
  readonly filePath: string;
}

export interface SessionMessage {
  attachments?: SourceReference[];
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  tool_calls?: Array<{ id?: string; name: string; args: Record<string, unknown> }>;
  tool_call_id?: string;
  /** Reasoning returned with an assistant turn, for providers that need it replayed. */
  reasoning?: string;
}

export interface CreateSessionOptions {
  /** A new ID from `newSessionId`, when something is stored for the session before it exists. */
  id?: string;
  workspace: string;
  model: string;
  penguinHome?: string;
  title?: string;
  titleSource?: SessionTitleSource;
  projectId?: string;
  parentSessionId?: string;
  branchType?: "fork" | "edit" | "regenerate";
  branchFromEventIndex?: number;
  attachments?: SourceReference[];
}

export interface CreateSessionBranchOptions {
  source: Session;
  /** Number of source events to copy, excluding the selected event when branching there. */
  eventCount: number;
  branchType: "fork" | "edit";
  branchFromEventIndex?: number;
  penguinHome?: string;
  title?: string;
}

export interface AppendSessionEventOptions {
  session: Session;
  event: Omit<SessionEvent, "timestamp">;
}

export interface LoadSessionOptions {
  id: string;
  penguinHome?: string;
  workspace?: string;
}

/** A `.jsonl` file in the sessions folder that cannot be listed. */
export interface CorruptSessionFile {
  /** File name without `.jsonl`. */
  id: string;
  /** Path of the file, exactly as it is on disk. */
  file: string;
  /** Fixed wording or an error code; never quotes the file. */
  reason: string;
}

export interface ListSessionsOptions {
  penguinHome?: string;
  workspace?: string;
  projectId?: string;
  projects?: readonly { id: string; workspace: string | null }[];
  /** Called on every listing for each file it had to leave out. The filters above cannot apply: its project is unknown. */
  onCorrupt?: (entry: CorruptSessionFile) => void;
  /** Also print a `console.warn` line, once per file and process. Default true. */
  warnCorrupt?: boolean;
}

export interface DeleteSessionOptions {
  id: string;
  penguinHome?: string;
}
