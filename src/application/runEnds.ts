import path from "node:path";
import { DEFAULT_SESSIONS_DIR_NAME, loadSession, readSessionHeader, runtimeLink, type Session } from "../sessions/index.js";
import { lastRun, readRunEndSummary, type RunEnd } from "../sessions/run-end.js";
import { sessionRunOwner } from "./sessionRunLease.js";

// A run without a recorded end is either still working, here or in another process, or it was cut off.
// Only the lease of its chat tells: it counts as long as the process that took it lives.

const runOf = (session: Session) => {
  const events = session.events.filter((event) => !(event.type === "meta" && event.id === session.id));
  return lastRun(events, session.id, runtimeLink(events)?.startEventIndex);
};

/** An unreadable lease counts as held: a running run must never be called interrupted. */
const held = (penguinHome: string, id: string) => sessionRunOwner(penguinHome, id).then(Boolean, () => true);

/**
 * How the last run of a chat ended; undefined while it still runs and when the chat does not tell.
 * `idle`: the caller holds the lease itself, so nothing runs.
 */
export async function chatRunEnd(penguinHome: string, session: Session, idle = false): Promise<RunEnd | undefined> {
  const run = runOf(session);
  if (!run || run.end) return run?.end;
  if (idle) return { state: "interrupted" };
  if (await held(penguinHome, session.id)) return undefined;
  // The run may have recorded its end between the reading of the chat and the question for its owner.
  const latest = await loadSession({ id: session.id, penguinHome }).then(runOf, () => undefined);
  return latest?.end ?? (latest?.startedAt === run.startedAt ? { state: "interrupted" } : undefined);
}

/** The same for a row of the chat list, from the file header alone. Chats of older versions have none. */
export async function listedRunEnd(penguinHome: string, id: string): Promise<Pick<RunEnd, "state" | "reason"> | undefined> {
  const file = path.join(penguinHome, DEFAULT_SESSIONS_DIR_NAME, `${id}.jsonl`);
  const read = async () => {
    const found = await readSessionHeader(file).catch(() => undefined);
    return found && readRunEndSummary(found.header);
  };
  const run = await read();
  if (!run || run.end) return run?.end ?? undefined;
  if (await held(penguinHome, id)) return undefined;
  const latest = await read();
  return latest?.end ?? (latest?.messageCount === run.messageCount ? { state: "interrupted" } : undefined);
}
