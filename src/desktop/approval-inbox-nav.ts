import type { InboxEntry } from "./approval-inbox-model.js";
import type { ApprovalCacheEntryView } from "./approval-run-cache.js";
import type { ApprovalCacheTarget } from "./run-cockpit-dock.js";

// Going through the approval inbox one entry at a time. Skip and Next only move this window's cursor: they send nothing and
// decide nothing. State only, no DOM and no network. Contract: src/desktop/REQUEST_DOCK_CONTRACT.md.

export interface InboxNav {
  /** Takes the current entries of `inboxEntries`. The cursor stays on its entry, or moves to the one after it once that is gone. */
  sync(entries: readonly InboxEntry[]): void;
  readonly current: InboxEntry | null;
  /** `index` counts from 0 and is -1 when the inbox is empty. */
  readonly position: { index: number; total: number };
  /** Moves the cursor, from the last entry back to the first. */
  next(): InboxEntry | null;
  /** Puts the current entry last and moves on. The request stays open on the server. */
  skip(): InboxEntry | null;
}

export function createInboxNav(): InboxNav {
  let order: InboxEntry[] = [];
  /** Keys in the order they were skipped. Entries that arrive later are shown before them. */
  let skipped: string[] = [];
  let cursor: string | null = null;

  const index = () => order.findIndex(entry => entry.key === cursor);
  const current = () => order[index()] ?? null;
  function arrange(entries: readonly InboxEntry[]) {
    const byKey = new Map(entries.map(entry => [entry.key, entry]));
    skipped = skipped.filter(key => byKey.has(key));
    order = [...[...byKey.values()].filter(({ key }) => !skipped.includes(key)), ...skipped.map(key => byKey.get(key)!)];
  }
  function next() {
    cursor = order[(index() + 1) % order.length]?.key ?? null;
    return current();
  }

  return {
    sync(entries) {
      const at = index();
      const following = at < 0 ? [] : [...order.slice(at), ...order.slice(0, at)];
      arrange(entries);
      cursor = (following.find(({ key }) => order.some(entry => entry.key === key)) ?? order[0])?.key ?? null;
    },
    get current() { return current(); },
    get position() { return { index: index(), total: order.length }; },
    next,
    skip() {
      const key = cursor;
      if (key === null) return null;
      next();
      skipped = [...skipped.filter(item => item !== key), key];
      arrange(order);
      return current();
    },
  };
}

// ---- Remembered approvals ---------------------------------------------------------

/** The entries of one run. `clear` answers with those of every run, so its result needs this too. */
export function cacheRows(entries: readonly ApprovalCacheEntryView[], runId: string): ApprovalCacheEntryView[] {
  return entries.filter(entry => entry.runId === runId);
}

/** What to clear: one entry or everything of one run. There is deliberately no way to name all runs here. */
export function clearTarget(input: { runId: string } | { entryId: string }): ApprovalCacheTarget {
  return "entryId" in input ? { scope: "entry", id: input.entryId } : { scope: "run", id: input.runId };
}
