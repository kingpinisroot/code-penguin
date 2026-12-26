import type { ElFn } from "./renderer-types.js";

/** One visual turn: a user message and the assistant block that answers it. */
export interface ChatTurn {
  section: HTMLElement;
  /** Model name for the assistant header, kept until the header exists. */
  label?: string;
  block?: HTMLElement;
  header?: HTMLElement;
}

/** A timeline message. Entries are compared field by field, so other fields may be present. */
export interface TimelineEntry {
  role: string;
  eventIndex: number;
  guidance?: { id: string };
}

/** A finished turn that a later timeline render can keep. */
export interface SealedTurn {
  turn: ChatTurn;
  runtime: string;
  entries: TimelineEntry[];
  /** Timeline index after the last entry. */
  end: number;
  /** Displayed model of each entry. */
  models: (string | undefined)[];
}

export interface ConversationTurns {
  reset(retained?: readonly Pick<SealedTurn, "turn">[]): void;
  begin(id?: string, cause?: string): ChatTurn;
  resolve(id?: string): ChatTurn;
  user(item: { id?: string; turnId?: string }, node?: Node | null): void;
  model(turn: ChatTurn | undefined, label?: string): void;
  assistant(turn: ChatTurn, runtime?: string, label?: string): HTMLElement;
  divider(node: Node): void;
  /** Put finished older turns and what stands between them above the first one. */
  prepend(older: Iterable<ChatTurn>, nodes: Iterable<Node>): void;
}

/** The parts of a tool result that its row shows. Each is optional: tools and older timelines differ. */
interface ToolResult {
  exitCode?: number;
  stdout?: unknown;
  stderr?: unknown;
  error?: unknown;
  details?: { outcome?: string };
  screenshot?: { width: number; height: number; bytes: number };
}

// The same turn index serves timeline replay and the stream that extends it.
// A user-only turn (e.g. the first of two queued messages) has no assistant yet.
export function conversationTurns(root: HTMLElement, el: ElFn,
  heading: (model?: string, runtime?: string) => HTMLElement): ConversationTurns {
  const turns = new Map<string, ChatTurn>();
  let current: ChatTurn | undefined;
  function reset(retained: readonly Pick<SealedTurn, "turn">[] = []) {
    turns.clear();
    current = undefined;
    for (const { turn } of retained) {
      current = turn;
      if (turn.section.dataset.turnId) turns.set(turn.section.dataset.turnId, turn);
    }
    if (!current) root.replaceChildren();
    else while (current.section.nextSibling) current.section.nextSibling.remove();
  }
  function begin(id?: string, cause?: string): ChatTurn {
    // Older timelines and segments without a preceding user can lack an ID.
    if (id && !turns.has(id) && current && !current.section.dataset.turnId &&
        (cause === "continue" || cause === "regenerate")) {
      current.section.dataset.turnId = id;
      turns.set(id, current);
    }
    if (id && turns.has(id)) {
      current = turns.get(id)!;
      return current;
    }
    const section = el("section", undefined, "chat-turn");
    if (id) section.dataset.turnId = id;
    root.append(section);
    current = { section };
    if (id) turns.set(id, current);
    return current;
  }
  function resolve(id?: string): ChatTurn {
    return id ? turns.get(id) ?? begin(id) : current ?? begin();
  }
  function user(item: { id?: string; turnId?: string }, node?: Node | null) {
    const turn = item.turnId ? resolve(item.turnId) : begin(item.id);
    current = turn;
    if (node) turn.section.prepend(node);
  }
  function model(turn: ChatTurn | undefined, label?: string) {
    if (!turn || !label) return;
    turn.label = label;
    if (!turn.header) return;
    let field = turn.header.querySelector<HTMLElement>(".response-model");
    if (!field) {
      field = el("small", undefined, "response-model");
      turn.header.querySelector(".author")!.after(field);
    }
    field.textContent = label;
  }
  function assistant(turn: ChatTurn, runtime?: string, label?: string): HTMLElement {
    if (!turn.block) {
      turn.block = el("div", undefined, "message assistant");
      turn.header = heading(label || turn.label, runtime);
      turn.block.append(turn.header);
      turn.section.append(turn.block);
    } else model(turn, label);
    return turn.block;
  }
  function divider(node: Node) {
    current = undefined;
    root.append(node);
  }
  function prepend(older: Iterable<ChatTurn>, nodes: Iterable<Node>) {
    root.prepend(...nodes);
    // A regenerated response continues its turn, however old that is.
    for (const turn of older) if (turn.section.dataset.turnId) turns.set(turn.section.dataset.turnId, turn);
  }
  return { reset, begin, resolve, user, model, assistant, divider, prepend };
}

export function toolOutcome(value: unknown, bash?: boolean): { label: string; detail?: string; output?: string } {
  let result = value as ToolResult | null | undefined;
  if (typeof value === "string") {
    try { result = JSON.parse(value); } catch { /* Legacy plain text. */ }
  }
  const exit = result?.exitCode;
  const outcome = result?.details?.outcome;
  if (bash && Number.isInteger(exit)) {
    const label = exit === 124 ? "Timed out" : exit === 130 ? "Stopped" : exit ? "Failed" : "Completed";
    const streams = (["stdout", "stderr"] as const).filter(key => typeof result![key] === "string" && result![key])
      .map(key => key + "\n" + result![key]);
    return { label, detail: "exit " + exit, output: streams.join("\n\n") };
  }
  if (result?.error) {
    const stopped = result.error === "Run stopped" || outcome === "cancelled";
    return { label: stopped ? "Stopped" : "Failed", detail: outcome };
  }
  return { label: "Completed" };
}

export const screenshotReasons: Partial<Record<string, string>> = {
  hidden: "Open the Browser tab so Penguin can take a screenshot.",
  no_page: "Open a page in the Browser tab first.",
  loading: "Wait for the page to finish loading.",
  capture_unavailable: "Screenshots are unavailable in this browser.",
  capture_failed: "Couldn’t capture the page. Keep the window visible and try again.",
  page_changed: "The page changed during capture. Try again on the current page.",
  cancelled: "Screenshot stopped.",
  connection_refused: "The page refused the connection. Check that the server is running.",
  blocked: "Browser policy blocked the page.",
  timeout: "The page took too long to load.",
  load_failed: "The page didn’t load. Check the address and try again.",
};

export function screenshotInfo(content: unknown, outcome?: string): string | undefined {
  let result = content as ToolResult | null | undefined;
  if (typeof content === "string") {
    try { result = JSON.parse(content); } catch { return screenshotReasons[outcome!]; }
  }
  const info = result?.screenshot;
  return info ? info.width + "×" + info.height + " JPEG · " + Math.ceil(info.bytes / 1024) + " KiB · For model only"
    : screenshotReasons[(outcome ?? result?.details?.outcome)!];
}

// Compare JSON timeline entries without allocating a second serialized transcript.
function sameEntry(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object" || Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every(key => Object.hasOwn(b, key) && sameEntry((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]));
}

// Keep only a contiguous, unchanged prefix. A new user message seals the
// preceding turn. Continuations, guidance, edits and handoffs replay normally.
export function retainedTurns<T extends SealedTurn>(saved: readonly T[] | undefined, root: Element,
  timeline: readonly TimelineEntry[], models: ReadonlyMap<number, string>, runtime: string): T[] {
  const kept: T[] = [];
  let section = root.firstElementChild;
  for (const record of saved ?? []) {
    const { turn, entries, end } = record;
    const next = timeline[end];
    if (section !== turn.section || record.runtime !== runtime || next?.role !== "user" || next.guidance ||
        section.querySelector(".inline-edit, .response-preview, .turn-notice") ||
        !entries.every((entry, i) => sameEntry(entry, timeline[end - entries.length + i]) &&
          record.models[i] === models.get(entry.eventIndex))) break;
    kept.push(record);
    section = section.nextElementSibling;
  }
  return kept;
}
