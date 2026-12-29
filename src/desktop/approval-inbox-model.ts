import type { RunEnd } from "../sessions/run-end.js";
import { continuationKind, requestKind, type ContinuationKind, type RunRequestKind } from "./request-dock-state.js";
import type { InboxItem } from "./renderer-types.js";

// Everything in this window that waits for the user, whichever chat it is in: open requests of every run and chats whose last
// run can go on. State only, no DOM and no network. Contract: src/desktop/REQUEST_DOCK_CONTRACT.md.

/** Where "Open chat" leads. Has the fields that `focusRun` of the run cockpit takes. */
export interface InboxJump {
  sessionId: string;
  projectId: string | null;
  runId?: string;
  approvalId?: string;
}

interface InboxEntryBase {
  /** Stable while the entry exists. */
  key: string;
  sessionId: string | null;
  projectId: string | null;
  projectName: string | null;
  /** The chat's title. */
  title: string;
  isCurrentChat: boolean;
  ownerLabel: "Current chat" | "Other chat";
  /**
   * Whether the inbox may offer to allow the request. False when part of a command is hidden from every redacted copy, so the
   * inbox can only deny it, and for a chat to continue, which happens in the chat.
   */
  canDecideHere: boolean;
  /** Null while a new chat has no ID yet. */
  jump: InboxJump | null;
}

export type InboxEntry =
  | InboxEntryBase & { type: "request"; kind: RunRequestKind; runId: string; approval: InboxItem; summary: string; createdAt: number; expiresAt: number }
  | InboxEntryBase & { type: "continuation"; kind: ContinuationKind; updatedAt: number | null };

/** A chat of the list, as far as the inbox reads it. */
export interface InboxChat {
  id: string;
  title?: string;
  projectId?: string | null;
  updatedAt?: string | number;
  archived?: boolean;
  runEnd?: Pick<RunEnd, "state" | "reason"> | null;
}

export interface InboxInput {
  /** `approvals` of GET /api/approvals. */
  approvals: readonly InboxItem[];
  chats?: readonly InboxChat[];
  /** What this window saw last of a chat's run. It counts more than what the list said when it was loaded. */
  outcomes?: ReadonlyMap<string, { end?: Pick<RunEnd, "state" | "reason"> }>;
  /** Chats with an active run. They have nothing to continue. */
  runningSessionIds?: Iterable<string | null | undefined>;
  projects?: readonly { id: string; name: string }[];
  /** The open chat. A new one may have only a run. */
  current: { sessionId?: string | null; runId?: string | null };
}

const time = (value: string | number | undefined): number | null => {
  const at = typeof value === "number" ? value : Date.parse(value ?? "");
  return Number.isFinite(at) ? at : null;
};

/** Requests first, the oldest on top because it expires first. Then the chats to continue, the latest on top. */
export function inboxEntries({ approvals, chats = [], outcomes, runningSessionIds = [], projects = [], current }: InboxInput): InboxEntry[] {
  const chatById = new Map(chats.map(chat => [chat.id, chat]));
  const describe = (sessionId: string | null, projectId: string | null, isCurrentChat: boolean, title?: string | null) => ({
    sessionId, projectId, projectName: projects.find(({ id }) => id === projectId)?.name ?? null,
    title: (sessionId && chatById.get(sessionId)?.title) || title || "New chat", isCurrentChat,
    ownerLabel: isCurrentChat ? "Current chat" as const : "Other chat" as const,
  });
  const busy = new Set(runningSessionIds);
  const requests = approvals.map((approval): Extract<InboxEntry, { type: "request" }> => {
    const { id, runId, sessionId, projectId } = approval;
    if (sessionId) busy.add(sessionId);
    return {
      type: "request", key: id, kind: requestKind(approval), runId, approval, summary: approval.summary,
      createdAt: approval.createdAt, expiresAt: approval.expiresAt,
      ...describe(sessionId, projectId, runId === current.runId || (sessionId !== null && sessionId === current.sessionId), approval.title),
      canDecideHere: !approval.risk?.signals.includes("hidden-content"),
      jump: sessionId ? { sessionId, projectId, runId, approvalId: id } : null,
    };
  }).sort((a, b) => a.createdAt - b.createdAt);
  const endings = chats.flatMap((chat): Extract<InboxEntry, { type: "continuation" }>[] => {
    const kind = continuationKind(outcomes?.get(chat.id)?.end ?? chat.runEnd);
    if (!kind || chat.archived || busy.has(chat.id)) return [];
    const projectId = chat.projectId ?? null;
    return [{
      type: "continuation", key: "continue:" + chat.id, kind, updatedAt: time(chat.updatedAt),
      ...describe(chat.id, projectId, chat.id === current.sessionId), canDecideHere: false, jump: { sessionId: chat.id, projectId },
    }];
  }).sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
  return [...requests, ...endings];
}
