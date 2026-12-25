// Which turns of a long chat are drawn. A chat opens with its latest turns; older ones follow when
// they are needed. Drawing all of a chat with 2,000 messages froze the window for seconds.

/** Turns drawn when a chat opens. */
export const FIRST_TURNS = 50;
/** Turns added while scrolling up. Each one blocks the window for about 10 ms, so a step stays small. */
export const SCROLL_TURNS = 10;
/** Turns drawn above a message that is jumped to. More than a screen, so that none are added during the jump. */
export const JUMP_TURNS = 25;

interface WindowItem {
  role: string;
  id?: string;
  turnId?: string;
  toolCallId?: string;
  toolCalls?: readonly { id?: string }[];
  guidance?: unknown;
  background?: unknown;
  runtimeHandoff?: unknown;
}

/**
 * Timeline indexes where drawing can start: a new question that nothing before it reaches across.
 * A turn that continues later and a tool call whose result comes later stay in one piece.
 */
export function turnCuts(timeline: readonly WindowItem[]): number[] {
  const reaches = new Array<number>(timeline.length).fill(-1);
  const turns = new Map<string, number>();
  const calls = new Map<string, number>();
  timeline.forEach((item, index) => {
    const turn = item.turnId ?? (item.role === "user" ? item.id : undefined);
    if (turn) {
      if (turns.has(turn)) reaches[turns.get(turn)!] = index;
      else turns.set(turn, index);
    }
    for (const { id } of item.toolCalls ?? []) if (id) calls.set(id, index);
    if (item.role !== "tool" || !item.toolCallId || !calls.has(item.toolCallId)) return;
    const call = calls.get(item.toolCallId)!;
    reaches[call] = Math.max(reaches[call], index);
    calls.delete(item.toolCallId);
  });
  const cuts: number[] = [];
  let reach = -1;
  timeline.forEach((item, index) => {
    if (reach < index && item.role === "user" && !item.guidance && !item.background && !item.runtimeHandoff) cuts.push(index);
    reach = Math.max(reach, reaches[index]);
  });
  return cuts;
}

/** Where to start so that the turn with message `eventIndex` is drawn as the last of `turns`. Without one, the latest turn. */
export function windowStart(timeline: readonly (WindowItem & { eventIndex: number })[], turns: number, eventIndex = Infinity): number {
  return turnCuts(timeline).filter(index => timeline[index].eventIndex <= eventIndex).at(-turns) ?? 0;
}
