// The order of the groups in the command palette without a mode prefix, and which row stays selected while results arrive.
// No DOM and no network.

export type PaletteGroupKind = "chat-titles" | "live" | "commands" | "chats" | "messages" | "files" | "settings" | "integrations" | "projects";

export interface OrderedPaletteGroup<T> {
  kind: PaletteGroupKind;
  heading: string;
  items: T[];
}

const HEADINGS: Readonly<Record<PaletteGroupKind, string>> = {
  "chat-titles": "Chats", live: "Runs and approvals", commands: "Commands", chats: "Chats", messages: "Messages", files: "Files",
  settings: "Settings", integrations: "Integrations", projects: "Projects",
};
const EMPTY_ORDER: readonly PaletteGroupKind[] = ["commands", "chats"];
const QUERY_ORDER: readonly PaletteGroupKind[] =
  ["chat-titles", "live", "commands", "chats", "messages", "files", "settings", "integrations", "projects"];

/** Whether every word of the query is in the chat's title. Pass the title alone: a match in a tag is no title hit. */
export function isTitleHit(title: string, query: string): boolean {
  const text = title.toLowerCase();
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  return words.length > 0 && words.every(word => text.includes(word));
}

/**
 * The groups in display order. Empty groups are left out, and a row that is in several groups stays in the first one.
 * Chats found by their title come first. The other chats join them under one heading when nothing stands between the two,
 * and are "Other chats" otherwise. An empty query shows commands and chats only; "Recent" is up to the palette.
 */
export function orderGroups<T extends { id: string }>(groups: ReadonlyMap<PaletteGroupKind, readonly T[]>,
  { emptyQuery = false }: { emptyQuery?: boolean } = {}): OrderedPaletteGroup<T>[] {
  const seen = new Set<string>();
  const ordered: OrderedPaletteGroup<T>[] = [];
  for (const kind of emptyQuery ? EMPTY_ORDER : QUERY_ORDER) {
    const items = (groups.get(kind) ?? []).filter(({ id }) => !seen.has(id) && seen.add(id));
    if (!items.length) continue;
    const previous = ordered.at(-1);
    if (kind === "chats" && previous?.kind === "chat-titles") previous.items.push(...items);
    else ordered.push({ kind, items, heading: kind === "chats" && ordered[0]?.kind === "chat-titles" ? "Other chats" : HEADINGS[kind] });
  }
  return ordered;
}

/**
 * Index of the row to select after the rows changed: the one the user moved to, wherever it is now. Otherwise the first,
 * so that a better match which arrives late is selected. -1 without rows.
 */
export function keepSelection(previousId: string | null, moved: boolean, ids: readonly string[]): number {
  if (!ids.length) return -1;
  return moved && previousId !== null ? Math.max(0, ids.indexOf(previousId)) : 0;
}
