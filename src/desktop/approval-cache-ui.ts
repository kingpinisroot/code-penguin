import { cacheRows, clearTarget } from "./approval-inbox-nav.js";
import type { ApprovalCacheEntryView } from "./approval-run-cache.js";
import type { ButtonFn, ElFn, NoticeFn } from "./renderer-types.js";
import type { ApprovalCacheClient } from "./run-cockpit-dock.js";

// What one run may do without asking again, below the approval inbox. One run at a time: there is no control that clears
// every run. Contract: src/desktop/REQUEST_DOCK_CONTRACT.md, "Remembered approvals".

export interface ApprovalCacheUiDeps {
  el: ElFn;
  button: ButtonFn;
  notice: NoticeFn;
  cache: ApprovalCacheClient;
}

/** The list changes only when a request is answered, so a poll does not need to ask every time. */
const REFRESH_MS = 2000;

export function createApprovalCacheSection({ el, button, notice, cache }: ApprovalCacheUiDeps) {
  const node = el("section", undefined, "approval-cache");
  node.hidden = true;
  const head = el("header", undefined, "approval-cache-head");
  const clearRun = button("Clear all", () => { if (runId) void clear(clearTarget({ runId })); });
  clearRun.dataset.cacheScope = "run";
  head.append(el("h3", "Run approval cache"), clearRun);
  const list = el("ul", undefined, "approval-cache-list");
  node.append(head, list);

  let runId: string | null = null;
  let generation = 0;
  let readAt = 0;
  let drawn = "";

  function draw(rows: ApprovalCacheEntryView[]) {
    const signature = JSON.stringify(rows.map(({ id, label, tool, uses }) => [id, label, tool, uses]));
    node.hidden = !rows.length;
    if (signature === drawn) return;
    drawn = signature;
    const focused = node.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset.cacheId : undefined;
    list.replaceChildren(...rows.map(entry => {
      const row = el("li", undefined, "approval-cache-row");
      row.dataset.cacheId = entry.id;
      const remove = button("Remove", () => void clear(clearTarget({ entryId: entry.id })));
      remove.dataset.cacheScope = "entry";
      remove.dataset.cacheId = entry.id;
      remove.setAttribute("aria-label", "Ask again for " + entry.label);
      row.append(el("span", entry.tool + " · " + entry.label + (entry.uses ? " · used " + entry.uses + "×" : "")), remove);
      return row;
    }));
    if (focused) (list.querySelector<HTMLElement>('button[data-cache-id="' + CSS.escape(focused) + '"]') ?? clearRun).focus({ preventScroll: true });
  }

  async function read(own: number, target: string) {
    try {
      const { entries } = await cache.list({ runId: target });
      if (own === generation) draw(cacheRows(entries, target));
    } catch { /* An older server has no cache to show. */ }
  }

  async function clear(target: Parameters<ApprovalCacheClient["clear"]>[0]) {
    const own = ++generation;
    const scope = runId;
    try {
      const { entries } = await cache.clear(target);
      // The answer lists what is left in every run.
      if (own === generation && scope) draw(cacheRows(entries, scope));
    } catch (error) { notice((error as Error).message); }
  }

  return {
    node,
    /** Shows the cache of one run, or nothing. */
    show(next: string | null) {
      clearRun.dataset.cacheId = next ?? "";
      if (next !== runId) {
        runId = next;
        readAt = 0;
        draw([]);
      }
      if (!next || Date.now() - readAt < REFRESH_MS) return;
      readAt = Date.now();
      void read(++generation, next);
    },
  };
}
