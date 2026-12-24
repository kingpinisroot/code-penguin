// Contracts of the composer: the state its parts share and everything app.ts passes in.
// Types only: this module emits no code. A type that only one part uses stays in that part.
import type { ComposerAttachment, DraftState, RendererDeps, RunView, ShortcutKey } from "./renderer-types.js";
import type { FailedSend, RunOutcomeRecord } from "./run-cockpit-ui.js";

export type SendOverride = "alternate" | "after";
export interface TextRange { start: number; end: number }

/** The code block editor. The replaced range and `dismissedAt` are offsets into the prompt. */
export interface CodeComposerState {
  open: boolean;
  replaceStart: number | null;
  replaceEnd: number | null;
  /** Start of a fence whose editor was closed. It does not open again for that fence. */
  dismissedAt: number | null;
  fromBackticks: boolean;
}

/** What the prompt and the insertions need from the drafts above them. */
export interface DraftActions {
  /** Leaves the prompt history. The current prompt becomes the draft. */
  clearRecall(): void;
  /** Deletes the pasted images that no draft, message or failed send refers to any more. */
  discardUnusedPastes(): void;
}

/** A message in the guidance tray. Only follow-ups for after the run (`afterRun`) always have a draft and a chat. */
interface GuidanceCard { session?: string; afterRun?: boolean; draft?: DraftState }

export interface ComposerDeps extends Pick<RendererDeps, "$" | "icon" | "request" | "state" | "el" | "button" | "notice" | "activeProject" | "modal"> {
  ariaShortcut(key: ShortcutKey): string;
  closeMentions(): void;
  // The composer is mounted before the modules that own these, so read them only when they are used.
  readonly syncDraft: () => void;
  readonly syncControls: () => void;
  readonly canQueueAfterRun: () => boolean;
  readonly sendAction: (override?: SendOverride) => string;
  readonly runs: ReadonlyMap<string, Pick<RunView, "sentDraft">>;
  readonly guidanceCards: ReadonlyMap<string | undefined, GuidanceCard>;
  readonly failedSends: ReadonlyMap<string, FailedSend>;
  /** How the last run of each chat ended, by chat ID. */
  readonly outcomes: Pick<Map<string, RunOutcomeRecord>, "delete">;
  readonly sameAttachments: (left: readonly ComposerAttachment[], right: readonly ComposerAttachment[]) => boolean;
  readonly removeFailure: (failure: FailedSend) => void;
  readonly runChat: (prompt: string) => Promise<unknown>;
  /** Follow-ups that wait for the chat's run to end, in sending order. */
  readonly queuedFor: (session: string) => GuidanceCard[];
  readonly currentView: Pick<RunView, "running" | "sentDraft">;
  readonly guidance: { send(text: string, mode?: string): Promise<void> };
  readonly followUps: { queueAfterRun(session: string, text: string): void; clearSession(session: string): void };
  readonly updateMentions: (explicitSearch?: boolean) => void;
  readonly openSkillPicker: (tab: "skills" | "plugins", preferred?: string) => void;
  readonly closeSlash: () => void;
  readonly updateSlash: () => void;
  readonly updateCommandHint: () => void;
}
