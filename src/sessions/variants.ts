import type { SessionEvent } from "./index.js";

export function responseVariants(events: readonly SessionEvent[]) {
  const anchors = new Map<number, {
    alternatives: Map<string, Array<{ event: SessionEvent; eventIndex: number }>>;
    selected?: string;
  }>();
  for (const [eventIndex, event] of events.entries()) {
    const target = event.responseVariant ?? event.variantSelection;
    if (!target || events[target.eventIndex]?.type !== "assistant" || events[target.eventIndex]?.responseVariant) continue;
    let anchor = anchors.get(target.eventIndex);
    if (!anchor) {
      anchor = { alternatives: new Map() };
      anchors.set(target.eventIndex, anchor);
    }
    if (event.variantSelection) {
      anchor.selected = target.id;
    } else {
      const group = anchor.alternatives.get(target.id) ?? [];
      group.push({ event, eventIndex });
      anchor.alternatives.set(target.id, group);
    }
  }
  return anchors;
}

export function selectedSessionEvents(events: readonly SessionEvent[], end = events.length) {
  const anchors = responseVariants(events);
  const selected: Array<{
    event: SessionEvent; eventIndex: number; variantStage?: boolean;
    variants?: { selected: number; count: number };
  }> = [];
  let replacingTools = false;
  for (let eventIndex = 0; eventIndex < end; eventIndex++) {
    const event = events[eventIndex];
    if (event.reverted || event.responseVariant || event.variantSelection) continue;
    if (event.type === "tool" && replacingTools) continue;
    if (event.type !== "meta" && event.type !== "tool") replacingTools = false;
    const anchor = anchors.get(eventIndex);
    const group = anchor?.selected ? anchor.alternatives.get(anchor.selected) : undefined;
    const variants = anchor?.alternatives.size ? {
      selected: group ? [...anchor.alternatives.keys()].indexOf(anchor.selected!) + 2 : 1,
      count: anchor.alternatives.size + 1,
    } : undefined;
    if (!group?.length) {
      selected.push({ event, eventIndex, variants });
      continue;
    }
    replacingTools = true;
    for (const stage of group.slice(0, -1)) selected.push({ ...stage, variantStage: true });
    selected.push({ event: group[group.length - 1].event, eventIndex, variants });
  }
  return selected;
}
