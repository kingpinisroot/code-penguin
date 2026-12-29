// PENGUIN: The recorder of turn checkpoints: observes a native run's tool events and reads the files around each built-in edit
// (writeFile, editFile, applyPatch: the tools that produce `changes` artifacts). It never runs a tool.
import { realpathSync } from "node:fs";
import path from "node:path";
import { CHANGE_LIMITS, CHANGE_TOOLS, changeTargets, isChangeArtifact, type ChangeArtifact } from "../core/changes.js";
import type { ToolApprovalRequest } from "../core/loop.js";
import type { AgentRuntime, RuntimeEvent } from "../runtime/agent.js";
import { unifiedDiff } from "../util/diff.js";
import { turnIdFor } from "./chat.js";
import { absentState, CHECKPOINT_LIMITS, gapState, locateInside, pathStamp, readFileState, readFileStateInSteps, sameContent,
  type CheckpointFileState, type CheckpointFileStatus, type CheckpointManifestFile, type ReadState } from "./turn-checkpoints-data.js";
import type { TurnCheckpointStore } from "./turn-checkpoints-store.js";
import type { PathDenied } from "./workbench-fs.js";

function decodeText(data: Buffer): string | undefined {
  if (data.includes(0)) return undefined;
  try { return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data); } catch { return undefined; }
}

const modeOf = ({ state }: ReadState) => state.exists && !("gap" in state) ? state.mode : undefined;
const sameState = (a: ReadState, b: ReadState) => (sameContent(a.state, b.state) ?? a.stamp === b.stamp) && modeOf(a) === modeOf(b);
const changeStatusOf = (before: CheckpointFileState, after: CheckpointFileState): CheckpointFileStatus =>
  !before.exists ? "added" : !after.exists ? "deleted" : "modified";

interface RecordedFile {
  path: string;
  absolute: string;
  before: ReadState;
  after: ReadState;
  /** Set for files known only from the tool's `changes` artifact. */
  reported?: { status: CheckpointFileStatus; additions: number; deletions: number };
  /** Line counts for the content pair `key`. */
  stats?: { key: string; additions: number; deletions: number; binary: boolean };
}

interface RecordedTurn {
  id: string;
  sessionId: string;
  turnId: string;
  eventIndex: number;
  turnAt: string;
  createdAt: string;
  files: Map<string, RecordedFile>;
  omitted: Set<string>;
  saved: boolean;
  dirty: boolean;
  writing: boolean;
  warnedSaveError?: boolean;
}

interface PendingFile {
  absolute: string;
  /** null for a file the turn already tracks. */
  before: ReadState | null;
  /** Set when a hook of the call changed the file: the state it left, without the content. `before` is from before the hook. */
  hooked?: ReadState;
}

interface PendingCall {
  files: Map<string, PendingFile>;
  /** Targets beyond the file limit, by path. */
  overflow: string[];
  /** The files were read before the call's hooks, which may still change them or name other targets. */
  prepared: boolean;
}

/** Bytes one event handler may still read before it returns. */
interface ReadBudget { left: number }
const callBudget = (): ReadBudget => ({ left: CHECKPOINT_LIMITS.callBytes });

/** The user message that began a turn. */
export interface CheckpointTurn { eventIndex: number; timestamp: string }

/**
 * Records the checkpoints of one native run. `observe` wraps the runtime: file
 * states are read on `tool_prepare` (before the call's hooks), on `tool_start`
 * (with the arguments the hooks left) and again after an approval wait, before
 * the tool runs, and compared once it ended. What the hooks did to the call's
 * files belongs to the turn. The first state seen in a turn stays its
 * "before". A new user message (prompt or guidance) begins a new turn.
 * Failures here never affect the run.
 */
export class TurnCheckpointRecorder {
  private readonly root: string | undefined;
  private boundary: CheckpointTurn | undefined;
  private turn: RecordedTurn | undefined;
  /** File states before each open tool call. */
  private readonly pending = new Map<string, PendingCall>();
  private chain: Promise<void> = Promise.resolve();

  constructor(private readonly options: {
    store: TurnCheckpointStore;
    workspace: string;
    isDenied: PathDenied;
    /** The run's conversation, once known. */
    sessionId(): string | undefined;
    /** The turn a run without a new user message continues (continue, regenerate). */
    turn?: CheckpointTurn;
    /** Notified once per turn when saving its checkpoint fails. */
    onSaveError?: (turnId: string, error: unknown) => void;
  }) {
    this.boundary = options.turn;
    try { this.root = realpathSync(options.workspace); } catch { this.root = undefined; }
  }

  observe(runtime: AgentRuntime): AgentRuntime {
    const guarded = (action: () => void) => { try { action(); } catch { /* a checkpoint never breaks a run */ } };
    return { ...runtime, run: async (turn) => {
      try {
        return await runtime.run({ ...turn,
          onEvent: (event) => { guarded(() => this.onEvent(event)); turn.onEvent(event); },
          approve: async (request) => {
            const allowed = await turn.approve(request);
            guarded(() => this.onDecision(request, allowed));
            return allowed;
          },
        });
      } finally { await this.finish().catch(() => undefined); }
    } };
  }

  private onEvent(event: RuntimeEvent): void {
    if (event.type === "tool_prepare") this.capture(event.id, event.name, event.args, true);
    else if (event.type === "activity" && event.nativeEvent) {
      const data = (event.nativeEvent.data ?? {}) as Record<string, unknown>;
      if (typeof data.id !== "string") return;
      if (event.nativeEvent.type === "tool_start") this.capture(data.id, data.name, data.args);
      else if (event.nativeEvent.type === "tool_end" || event.nativeEvent.type === "tool_error") this.settle(data.id);
    } else if (event.type === "message" || event.type === "preview") {
      if (event.type === "message" && event.event.type === "user") {
        this.endTurn();
        this.boundary = { eventIndex: event.eventIndex, timestamp: event.event.timestamp };
      } else if (event.event.type === "tool") {
        // Calls that were blocked or stopped end without a tool_end event.
        if (event.event.tool_call_id) this.settle(event.event.tool_call_id);
        if (isChangeArtifact(event.event.changes)) this.addReported(event.event.changes);
      }
    }
  }

  /** An approval can wait for minutes: the state that counts is the one when it was granted. */
  private onDecision(request: ToolApprovalRequest, allowed: boolean): void {
    const call = request.callId ? this.pending.get(request.callId) : undefined;
    if (!request.callId || !call) return;
    if (allowed) this.capture(request.callId, request.tool, request.args);
    // The tool does not run, but its hooks did.
    else this.pending.set(request.callId, { files: this.hookChanges(call, callBudget()), overflow: [], prepared: false });
  }

  private currentTurn(): RecordedTurn | undefined {
    const sessionId = this.options.sessionId();
    if (this.turn || !this.boundary || !sessionId) return this.turn;
    return this.turn = { id: this.options.store.open(), sessionId, turnId: turnIdFor(sessionId, this.boundary.eventIndex),
      eventIndex: this.boundary.eventIndex, turnAt: this.boundary.timestamp, createdAt: new Date().toISOString(),
      files: new Map(), omitted: new Set(), saved: false, dirty: false, writing: false };
  }

  /** Snapshot bytes of the turn still available. End states without content are not stored and do not count. */
  private remainingBytes(): number {
    const size = ({ state }: ReadState) => state.exists && "size" in state ? state.size : 0;
    let used = 0;
    for (const { before, after } of this.turn?.files.values() ?? []) used += size(before) + (after.data ? size(after) : 0);
    for (const { files } of this.pending.values()) for (const { before } of files.values()) if (before) used += size(before);
    return CHECKPOINT_LIMITS.checkpointBytes - used;
  }

  private capture(callId: string, tool: unknown, args: unknown, prepared = false): void {
    if (!this.root || typeof tool !== "string" || !CHANGE_TOOLS.has(tool) || !args || typeof args !== "object") return;
    const turn = this.currentTurn();
    if (!turn) return;
    const files: PendingCall["files"] = new Map();
    const overflow: string[] = [];
    const budget = callBudget();
    const earlier = this.pending.get(callId);
    this.pending.set(callId, { files, overflow, prepared });
    for (const input of new Set(changeTargets(tool, args as Record<string, unknown>).flatMap(({ from, to }) => [from, to]))) {
      const target = locateInside(this.root, input);
      if (!target || files.has(target.relative) || turn.omitted.has(target.relative) || this.options.isDenied(target.absolute)) continue;
      if (files.size >= CHECKPOINT_LIMITS.files) { overflow.push(target.relative); continue; }
      const known = earlier?.files.get(target.relative);
      files.set(target.relative, turn.files.has(target.relative) ? { absolute: target.absolute, before: null }
        : known?.before ? this.readAgain(known, known.before, earlier!.prepared, budget)
          : { absolute: target.absolute, before: this.readBefore(target.absolute, budget) });
    }
    if (!earlier) return;
    // A hook may have changed a file and then sent the tool to another one.
    for (const [relative, file] of this.hookChanges(earlier, budget, files)) files.set(relative, file);
  }

  /** The files a hook of the call changed and nobody else since, except those in `skip`. */
  private hookChanges({ files, prepared }: PendingCall, budget: ReadBudget, skip?: ReadonlyMap<string, unknown>): PendingCall["files"] {
    const changed: PendingCall["files"] = new Map();
    for (const [relative, file] of files) {
      if (!file.before || skip?.has(relative) || !(prepared || file.hooked)) continue;
      const current = this.readAgain(file, file.before, prepared, budget);
      if (current.hooked) changed.set(relative, current);
    }
    return changed;
  }

  /**
   * A file that was already read for this call, as the tool finds it now. A change while the hooks ran (`prepared`) is
   * theirs. A later one was made by someone else during an approval wait, and undoing the turn must not undo that.
   */
  private readAgain(file: PendingFile, before: ReadState, prepared: boolean, budget: ReadBudget): PendingFile {
    const { absolute, hooked } = file;
    const now = this.readBefore(absolute, budget, hooked ?? before);
    if (hooked && sameState(hooked, now)) return file;
    if (!prepared || sameState(before, now)) return { absolute, before: now };
    delete now.data;
    return { absolute, before, hooked: now };
  }

  /** The state before a call. A read from before its approval is used again while the file is unchanged. */
  private readBefore(absolute: string, budget: ReadBudget, earlier?: ReadState): ReadState {
    if (earlier?.settled && earlier.stamp === pathStamp(absolute)) return earlier;
    const before = readFileState(this.root!, absolute, Math.min(budget.left, this.remainingBytes()));
    budget.left -= before.data?.length ?? 0;
    return before;
  }

  /** Compare the call's files with their state before it. */
  private settle(callId: string): void {
    const call = this.pending.get(callId);
    const turn = this.turn;
    this.pending.delete(callId);
    if (!call || !turn) return;
    let changed = false;
    const budget = callBudget();
    for (const [relative, { absolute, before }] of call.files) {
      const known = turn.files.get(relative);
      if (known) { changed = this.refresh(known, budget) || changed; continue; }
      if (!before) continue;
      const after = this.readAfter(absolute, before, budget);
      if (sameContent(before.state, after.state) ?? before.stamp === after.stamp) continue;
      changed = true;
      if (turn.files.size >= CHECKPOINT_LIMITS.files) { turn.omitted.add(relative); continue; }
      turn.files.set(relative, { path: relative, absolute, before, after });
    }
    if (!changed) return;
    for (const relative of call.overflow) turn.omitted.add(relative);
    this.persist(turn);
  }

  /** The current state of a file when its content need not be read for it. */
  private knownAfter(absolute: string, before: ReadState): ReadState | undefined {
    const stamp = pathStamp(absolute);
    if (!locateInside(this.root!, absolute)) return gapState("unreadable", stamp);
    if (stamp === "absent") return absentState();
    // A "before" that was not captured makes the content irrelevant.
    if (before.state.exists && "gap" in before.state) return gapState(before.state.gap, stamp);
    return before.settled && before.stamp === stamp ? { state: before.state, stamp, settled: true } : undefined;
  }

  /**
   * The current state of a file, read while the run waits. A file beyond the
   * budget counts as changed for now; `finish` reads it once the run is over.
   */
  private readAfter(absolute: string, before: ReadState, budget: ReadBudget): ReadState {
    const known = this.knownAfter(absolute, before);
    if (known) return known;
    const after = readFileState(this.root!, absolute, budget.left);
    if (after.state.exists && "gap" in after.state && after.state.gap === "size_limit") after.stamp = `later:${after.stamp}`;
    budget.left -= after.data?.length ?? 0;
    // Its hash is what notices later changes. The content only serves the diff, so it yields to the limits.
    if (after.data && after.data.length > this.diffBytesLeft()) delete after.data;
    return after;
  }

  private diffBytesLeft(): number {
    return Math.min(CHECKPOINT_LIMITS.diffSourceBytes, this.remainingBytes());
  }

  private refresh(file: RecordedFile, budget: ReadBudget): boolean {
    if (pathStamp(file.absolute) === file.after.stamp) return false;
    file.after = this.readAfter(file.absolute, file.before, budget);
    return true;
  }

  /** Files a call changed that were not seen before it (for example a hook rewrote its arguments). */
  private addReported(artifact: ChangeArtifact): void {
    const turn = this.currentTurn();
    if (!turn || !this.root) return;
    let changed = false;
    const add = (relative: string, status: CheckpointFileStatus, additions: number, deletions: number) => {
      if (turn.files.has(relative) || turn.omitted.has(relative)) return;
      changed = true;
      if (turn.files.size >= CHECKPOINT_LIMITS.files) { turn.omitted.add(relative); return; }
      const unknown: ReadState = { state: { exists: true, gap: "not_captured" }, stamp: "not_captured" };
      turn.files.set(relative, { path: relative, absolute: path.join(this.root!, relative), before: unknown, after: unknown,
        reported: { status, additions, deletions } });
    };
    for (const file of artifact.files) {
      if (file.previousPath && locateInside(this.root, file.previousPath)) add(file.previousPath, "deleted", 0, 0);
      add(file.path, file.status === "renamed" ? "added" : file.status, file.additions ?? 0, file.deletions ?? 0);
    }
    if (changed) this.persist(turn);
  }

  /**
   * Take the turn's final state: later shell or helper edits to tracked files
   * belong to it. A new user message follows, so this reads within a budget.
   */
  private endTurn(): void {
    for (const callId of [...this.pending.keys()]) this.settle(callId);
    const { turn } = this;
    if (!turn) return;
    const budget = callBudget();
    try { for (const file of turn.files.values()) if (!file.reported) this.refresh(file, budget); }
    finally { this.seal(turn); }
  }

  /** Save the turn and stop recording it. */
  private seal(turn: RecordedTurn): void {
    this.turn = undefined;
    this.persist(turn);
    this.chain = this.chain.then(() => this.options.store.close(turn.id));
  }

  /** The run is over and no tool is running: read the last turn's final state without blocking. */
  private async finish(): Promise<void> {
    try {
      for (const callId of [...this.pending.keys()]) this.settle(callId);
      const { turn } = this;
      if (!turn) return;
      try {
        for (const file of [...turn.files.values()]) {
          if (file.reported || pathStamp(file.absolute) === file.after.stamp) continue;
          file.after = this.knownAfter(file.absolute, file.before)
            ?? await readFileStateInSteps(this.root!, file.absolute, this.diffBytesLeft());
        }
      } finally { this.seal(turn); }
    } finally {
      await this.chain;
      await this.options.store.prune();
    }
  }

  /** Save the turn's latest state; saves are serialized and repeated calls coalesce. */
  private persist(turn: RecordedTurn): void {
    turn.dirty = true;
    if (turn.writing) return;
    turn.writing = true;
    this.chain = this.chain.then(async () => {
      try {
        while (turn.dirty) {
          turn.dirty = false;
          await this.save(turn);
        }
      } catch (error) {
        // disk full or no access: the run continues, the previous version stays
        if (!turn.warnedSaveError) {
          turn.warnedSaveError = true;
          try { this.options.onSaveError?.(turn.id, error); } catch { /* never break the run */ }
        }
      }
      finally { turn.writing = false; }
    });
  }

  private async save(turn: RecordedTurn): Promise<void> {
    const { store } = this.options;
    // Entries are copied: events keep updating the originals while this writes.
    const files = [...turn.files.values()].filter(({ before, after, reported }) =>
      reported || !(sameContent(before.state, after.state) ?? before.stamp === after.stamp))
      .map((source) => ({ source, before: source.before, after: source.after }));
    if (!files.length && !turn.omitted.size) {
      if (turn.saved) await store.remove(turn.sessionId, turn.id);
      turn.saved = false;
      return;
    }
    if (!turn.saved) await store.prune();
    const key = { sessionId: turn.sessionId, id: turn.id };
    const blobs = new Map<string, Buffer>();
    let storedBytes = 0;
    const stored = new Set<string>();
    const keep = ({ state, data }: ReadState, always: boolean): void => {
      if (!state.exists || "gap" in state || stored.has(state.sha256)) return;
      if (!always && (!data || storedBytes + state.size > CHECKPOINT_LIMITS.checkpointBytes)) return;
      stored.add(state.sha256);
      storedBytes += state.size;
      if (data) blobs.set(state.sha256, data);
    };
    // What restore needs goes first; end states only serve the diff.
    for (const { before } of files) keep(before, true);
    for (const { after } of files) keep(after, false);
    const entries: CheckpointManifestFile[] = [];
    for (const { source, before, after } of files) {
      const counts = source.reported ?? await this.stats(key, source, before, after);
      entries.push({ path: source.path, status: source.reported?.status ?? changeStatusOf(before.state, after.state),
        additions: counts.additions, deletions: counts.deletions, binary: "binary" in counts && counts.binary,
        before: before.state, after: after.state });
    }
    await store.save({ version: 1, ...key, turnId: turn.turnId, eventIndex: turn.eventIndex, turnAt: turn.turnAt,
      createdAt: turn.createdAt, workspace: this.root!, files: entries, omittedFiles: turn.omitted.size, storedBytes }, blobs);
    turn.saved = true;
    // The snapshots are on disk now.
    for (const { before } of files) delete before.data;
  }

  /** Net line counts of a file over the turn, computed once per content pair. */
  private async stats(key: { sessionId: string; id: string }, file: RecordedFile, before: ReadState, after: ReadState) {
    const hash = ({ state }: ReadState) => !state.exists ? "absent" : "gap" in state ? state.gap : state.sha256;
    const pair = `${hash(before)}:${hash(after)}`;
    if (file.stats?.key === pair) return file.stats;
    const content = async ({ state, data }: ReadState) => !state.exists ? Buffer.alloc(0) : data ?? await this.options.store.readBlob(key, state);
    const [old, current] = await Promise.all([content(before), content(after)]);
    const texts = [old, current].map((data) => data && decodeText(data));
    const binary = Boolean((old && texts[0] === undefined) || (current && texts[1] === undefined));
    const diff = texts[0] !== undefined && texts[1] !== undefined && old!.length <= CHECKPOINT_LIMITS.diffSourceBytes
      ? unifiedDiff(texts[0], texts[1], 0, CHANGE_LIMITS.maxEdits) : { additions: 0, deletions: 0 };
    return file.stats = { key: pair, additions: diff.additions, deletions: diff.deletions, binary };
  }
}
