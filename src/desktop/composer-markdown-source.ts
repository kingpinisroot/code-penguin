/// <reference lib="es2023.array" />
// Live Markdown for the chat composer. The textarea keeps the Markdown source at
// all times. This editor is a view of it: every edit turns the DOM into a list of
// items, changes that list, writes Markdown, and patches only the nodes that differ.
import type { ContextToken } from "./renderer-types.js";

export const CHIP = "\uFFFC";
export const PLACEHOLDER = "\u200b";
const PUNCTUATION = /[!-/:-@[-`{-~\p{P}\p{S}]/u;
const LINK = /\[((?:\\.|[^[\]\\])+)\]\((https?:\/\/[^\s()<>\uFFFC]+(?:\([^\s()<>\uFFFC]*\)[^\s()<>\uFFFC]*)*)\)/iy;
const BARE_URL = /https?:\/\/[^\s<>*~`()[\]\uFFFC]+/iy;
const MAX_NESTING = 6;

/** A context chip of the composer. This module only needs its text and place. */
export interface ChipToken {
  text: string;
  at: number;
  file?: ContextToken["file"];
  skill?: ContextToken["skill"];
  excerpt?: ContextToken["excerpt"];
}
export interface Chip { token: ChipToken; node?: Node }

/** The block format of a line, as its Markdown marker says. */
export type LineFormat = { raw?: boolean } & (
  | { type: "P" | "HR" | "QUOTE" }
  | { type: "H"; level: number }
  | { type: "LI"; ordered: true; indent: string; number: number; delimiter: string }
  | { type: "LI"; ordered: false; indent: string; number?: undefined; delimiter?: undefined }
  | { type: "PRE"; fence: string; info: string });
type ParsedLine = LineFormat & { prefix: number };
export type SourceLine = ParsedLine & { text: string; start: number; end: number; lead: number };

interface TextNode { text: string; chip?: undefined; tag?: undefined; data?: undefined }
interface ChipNode { chip: Chip; text?: undefined; tag?: undefined; data?: undefined }
interface ElementData {
  open?: string;
  close?: string;
  href?: string;
  indent?: string;
  delimiter?: string;
  start?: number;
  fence?: string;
  info?: string;
}
export interface ElementNode { tag: string; data: ElementData; kids: TreeNode[]; key?: string; text?: undefined; chip?: undefined }
export type TreeNode = TextNode | ChipNode | ElementNode;

/** One entry of the flat list that editing works on. See `isContent` for the kinds. */
export interface EditorItem {
  line?: LineFormat;
  text?: string;
  chip?: Chip;
  open?: string;
  close?: string;
  code?: boolean;
  /** The same object on both ends of a format. */
  id?: object;
  mark?: string;
}

interface Span { tag: string; open: string; close: string; href?: string; from: number; to: number }
type TakeChip = () => Chip;

const isSpace = (char: string | undefined) => char === undefined || /\s/.test(char);
const isPunctuation = (char: string | undefined) => char !== undefined && char !== CHIP && PUNCTUATION.test(char);
const isWord = (char: string | undefined) => char !== undefined && char !== CHIP && /[\p{L}\p{N}_]/u.test(char);
export const indentWidth = (indent: string) => indent.replaceAll("\t", "    ").length;

function safeUrl(value: string) {
  try { return ["http:", "https:"].includes(new URL(value).protocol); } catch { return false; }
}

function runLength(text: string, index: number) {
  let end = index;
  while (text[end] === text[index]) end++;
  return end - index;
}

/** The code span or link that starts at `index`, if there is one. */
function atomAt(text: string, index: number, end: number, dead: Set<string>): Span | undefined {
  if (text[index] === "`") {
    const size = runLength(text, index);
    if (dead.has("`" + size)) return;
    for (let at = index + size; at < end; at++) {
      if (text[at] !== "`") continue;
      const closing = runLength(text, at);
      if (closing === size) {
        const mark = "`".repeat(size);
        return { tag: "CODE", open: mark, close: mark, from: index + size, to: at };
      }
      at += closing - 1;
    }
    dead.add("`" + size);
    return;
  }
  if (text[index] !== "[" || text[index - 1] === "!") return;
  LINK.lastIndex = index;
  const match = LINK.exec(text);
  if (!match || LINK.lastIndex > end || !safeUrl(match[2])) return;
  return { tag: "A", open: "[", close: "](" + match[2] + ")", href: match[2], from: index + 1, to: index + 1 + match[1].length };
}

function canOpen(text: string, index: number, size: number) {
  const before = text[index - 1], after = text[index + size];
  if (isSpace(after) || before === "/") return false;
  if (isPunctuation(after) && !isSpace(before) && !isPunctuation(before)) return false;
  // 2*3*4 is arithmetic, and snake_case is a name.
  if (text[index] === "*" && /\d/.test(before ?? "") && /\d/.test(after)) return false;
  return text[index] !== "_" || !isWord(before);
}

function canClose(text: string, index: number, size: number) {
  const before = text[index - 1], after = text[index + size];
  if (isSpace(before) || after === "/") return false;
  if (isPunctuation(before) && !isSpace(after) && !isPunctuation(after)) return false;
  return text[index] !== "_" || !isWord(after);
}

function closingAt(text: string, mark: string, from: number, end: number, dead: Set<string>): number | undefined {
  const char = mark[0];
  for (let at = from; at < end; at++) {
    if (text[at] === "\\") { at++; continue; }
    const atom = atomAt(text, at, end, dead);
    if (atom) { at = atom.to + atom.close.length - 1; continue; }
    if (text[at] === "`") { at += runLength(text, at) - 1; continue; }
    if (text[at] !== char) continue;
    const size = Math.min(runLength(text, at), end - at);
    if (size >= mark.length && size <= 3 && canClose(text, at, size) && !(mark.length === 1 && size === 2)) {
      const closing = at + size - mark.length;
      if (closing > from) return closing;
    }
    // Step over a nested pair, such as *a **b** c*.
    if (mark.length === 1 && size === 2 && canOpen(text, at, 2) && !dead.has(char + char)) {
      const nested = closingAt(text, char + char, at + 2, end, dead);
      if (nested !== undefined) { at = nested + 1; continue; }
    }
    at += size - 1;
  }
  dead.add(mark);
}

function emphasisAt(text: string, index: number, end: number, dead: Set<string>): Span | undefined {
  const char = text[index];
  const size = runLength(text, index);
  if (size > 3 || (char === "~" && size !== 2) || !canOpen(text, index, size)) return;
  const mark = size === 1 ? char : char + char;
  if (dead.has(mark)) return;
  const from = index + mark.length;
  const to = closingAt(text, mark, from, end, dead);
  // Leave names such as __init__ alone.
  if (to === undefined || (mark === "__" && /^[a-z0-9_]+$/.test(text.slice(from, to)))) return;
  return { tag: char === "~" ? "DEL" : mark.length === 1 ? "EM" : "STRONG", open: mark, close: mark, from, to };
}

/** Inline Markdown as a tree. Anything outside the supported set stays literal text. */
function parseInline(text: string, takeChip: TakeChip, from = 0, end = text.length, depth = 0, inLink = false): TreeNode[] {
  const nodes: TreeNode[] = [];
  const dead = new Set<string>();
  let literal = "";
  function flush() {
    if (literal) nodes.push({ text: literal });
    literal = "";
  }
  for (let at = from; at < end;) {
    const char = text[at];
    if (char === CHIP) {
      flush();
      nodes.push({ chip: takeChip() });
      at++;
      continue;
    }
    if (char === "\\" && at + 1 < end && isPunctuation(text[at + 1])) {
      literal += text.slice(at, at + 2);
      at += 2;
      continue;
    }
    BARE_URL.lastIndex = at;
    const url = (char === "h" || char === "H") && !isWord(text[at - 1]) && BARE_URL.exec(text);
    if (url) {
      const stop = Math.min(end, BARE_URL.lastIndex);
      literal += text.slice(at, stop);
      at = stop;
      continue;
    }
    if (!"`[*_~".includes(char)) { literal += char; at++; continue; }
    const span = "`[".includes(char) ? (char === "[" && inLink ? undefined : atomAt(text, at, end, dead))
      : depth < MAX_NESTING ? emphasisAt(text, at, end, dead) : undefined;
    if (!span) {
      const size = char === "[" ? 1 : Math.min(runLength(text, at), end - at);
      literal += text.slice(at, at + size);
      at += size;
      continue;
    }
    flush();
    const { tag, open, close, href, to } = span;
    nodes.push({ tag, data: { open, close, href }, kids: tag === "CODE" ? parsePlain(text.slice(span.from, to), takeChip)
      : parseInline(text, takeChip, span.from, to, depth + 1, inLink || tag === "A") });
    at = to + close.length;
  }
  flush();
  return nodes;
}

function parsePlain(text: string, takeChip: TakeChip): TreeNode[] {
  return text.split(CHIP).flatMap((part, index): TreeNode[] => [
    ...(index ? [{ chip: takeChip() }] : []), ...(part ? [{ text: part }] : []),
  ]);
}

/** Markdown needs an empty line here, or the next line joins the block before it. */
function needsBlankLine(previous: LineFormat & { text: string }, next: LineFormat & { text: string }) {
  if (next.type === "P") return ["LI", "QUOTE"].includes(previous.type) && /^\S/.test(next.text);
  return previous.type === "P" && previous.text !== "" &&
    (next.type === "HR" || (next.type === "LI" && next.ordered && next.number !== 1));
}

function parseLine(row: string, previous: SourceLine | undefined, inList: boolean, last: boolean, edited: boolean): ParsedLine {
  let match: RegExpExecArray | null;
  if (!last && !edited && /^ {0,3}([-*_])[ \t]*(?:\1[ \t]*){2,}$/.test(row)) return { type: "HR", prefix: row.length };
  if ((match = /^ {0,3}(#{1,6})[ \t]+/.exec(row))) return { type: "H", level: match[1].length, prefix: match[0].length };
  if ((match = /^([ \t]*)(?:[-*+]|(\d{1,9})([.)]))[ \t]+/.exec(row)) && (inList || indentWidth(match[1]) < 4)) {
    const [prefix, indent, digits, delimiter] = match;
    const number = Number(digits);
    // A sentence may wrap in front of a year. Only a typed number starts a list there.
    if (!digits || number === 1 || edited || previous?.type !== "P" || !previous.text) {
      return digits ? { type: "LI", ordered: true, indent, number, delimiter, prefix: prefix.length }
        : { type: "LI", ordered: false, indent, prefix: prefix.length };
    }
  }
  if ((match = /^ {0,3}>( ?)/.exec(row)) && (match[1] || row.length > match[0].length || previous?.type === "QUOTE")) {
    return { type: "QUOTE", prefix: match[0].length };
  }
  return { type: "P", prefix: 0 };
}

/**
 * Split folded source (one CHIP character per context chip) into lines. `carets`
 * are offsets in that source. They come back as a line number and an offset into
 * the line's own content.
 */
export function parseBlocks(source: string, chips: Chip[] = [], carets: number[] = []) {
  const rows: Array<{ text: string; start: number }> = [];
  let offset = 0;
  for (const text of source.split("\n")) {
    rows.push({ text, start: offset });
    offset += text.length + 1;
  }
  const touches = (row: { text: string; start: number }) => carets.some(caret => caret >= row.start && caret <= row.start + row.text.length);
  const lines: SourceLine[] = [];
  let chip = 0, inList = false;
  function add(line: ParsedLine & { text: string }, row: { text: string; start: number }, lead = 0) {
    lines.push({ ...line, start: row.start, lead, end: row.start + row.text.length });
    chip += line.text.split(CHIP).length - 1;
  }
  for (let index = 0; index < rows.length; index++) {
    const row = rows[index];
    const fence = /^([ \t]*)(`{3,}|~{3,})([^`\uFFFC]*)$/.exec(row.text);
    if (fence) {
      const [, indent, mark, info] = fence;
      const closing = rows.findIndex((item, at) => at > index && item.text.trim().length >= mark.length &&
        item.text.trim() === mark[0].repeat(item.text.trim().length));
      if (closing > 0 && !indent) {
        const text = rows.slice(index + 1, closing).map(item => item.text).join("\n");
        const start = row.start + row.text.length + 1;
        lines.push({ type: "PRE", fence: mark, info, text, prefix: 0, lead: 0, start, end: start + text.length });
        chip += text.split(CHIP).length - 1;
        index = closing;
        inList = false;
        continue;
      }
      // Indented or unfinished code stays as typed, so nothing in it is rewritten.
      if (closing > 0 || !touches(row)) {
        const stop = closing > 0 ? closing : rows.length - 1;
        for (; index <= stop; index++) add({ type: "P", raw: true, prefix: 0, text: rows[index].text }, rows[index]);
        index = stop;
        continue;
      }
    }
    // A file chip takes no text. It must not hide the marker behind it.
    let lead = 0;
    while (row.text[lead] === CHIP && !chips[chip + lead]?.token.text) lead++;
    const rest = row.text.slice(lead);
    const line = parseLine(rest, lines.at(-1), inList, index === rows.length - 1, touches(row));
    if (line.type === "LI") inList = true;
    else if (/^\S/.test(rest)) inList = false;
    add({ ...line, text: line.type === "HR" ? "" : row.text.slice(0, lead) + rest.slice(line.prefix) }, row, lead);
  }
  const kept = lines.filter((line, index) => !(line.type === "P" && !line.text && index && index < lines.length - 1 &&
    needsBlankLine(lines[index - 1], lines[index + 1]) && !carets.some(caret => caret >= line.start && caret <= line.end)));
  const points = carets.map(caret => {
    let index = kept.findIndex(line => caret <= line.end);
    if (index < 0) index = kept.length - 1;
    const { start, lead, prefix, text } = kept[index];
    const inside = Math.max(0, caret - start);
    return { line: index, offset: Math.min(text.length, inside <= lead ? inside : Math.max(lead, inside - prefix)) };
  });
  return { lines: kept, points };
}

export function buildTree(lines: Array<LineFormat & { text: string }>, chips: Chip[]) {
  let used = 0;
  const takeChip = () => chips[used++];
  const blocks: ElementNode[] = [];
  let group: ElementNode | undefined;
  for (const line of lines) {
    const { type, text } = line;
    const kids = type === "PRE" || line.raw ? parsePlain(text, takeChip) : parseInline(text, takeChip);
    // An empty line, and the last empty line of code, only take up space with a break.
    if (!kids.length || (type === "PRE" && text.endsWith("\n"))) kids.push({ tag: "BR", data: {}, kids: [] });
    if (type === "LI") {
      const { ordered, indent, delimiter, number } = line;
      const key = "LI" + [ordered, indent, delimiter].join();
      if (group?.key !== key) {
        group = { key, tag: ordered ? "OL" : "UL", data: { indent, delimiter, start: ordered ? number : undefined }, kids: [] };
        blocks.push(group);
      }
      group!.kids.push({ tag: "LI", data: {}, kids });
    } else if (type === "QUOTE") {
      if (group?.key !== "QUOTE") blocks.push(group = { key: "QUOTE", tag: "BLOCKQUOTE", data: {}, kids: [] });
      group!.kids.push({ tag: "P", data: {}, kids });
    } else {
      group = undefined;
      blocks.push(type === "HR" ? { tag: "HR", data: {}, kids: [] }
        : type === "PRE" ? { tag: "PRE", data: { fence: line.fence, info: line.info }, kids: [{ tag: "CODE", data: {}, kids }] }
        : { tag: type === "H" ? "H" + line.level : "P", data: {}, kids });
    }
  }
  return blocks;
}

/** `rich`: formatting that plain text cannot show. `any` also counts fenced code. */
export function formatsOf(source: string, chips: Chip[] = []) {
  if (!/[#*_~`>[\]-]|^\s*\d+[.)]/m.test(source)) return { rich: false, any: false };
  const { lines } = parseBlocks(source, chips);
  const inline = (nodes: TreeNode[]) => nodes.some(node => node.data?.open);
  const rich = lines.some(line => !["P", "PRE"].includes(line.type) ||
    (line.type === "P" && !line.raw && inline(parseInline(line.text, () => ({}) as Chip))));
  return { rich, any: rich || lines.some(line => line.type === "PRE") };
}

/** Whether a paste is one code snippet, rather than prose or a Markdown document. */
export function isCodePaste(text: string) {
  const rows = text.trim().split("\n");
  if (rows.length < 2 || text.trim().startsWith("```")) return false;
  const syntax = /^\s*(?:import |export |(?:async )?(?:def|function) |class |(?:const|let|var) |#include |#!|SELECT |CREATE TABLE |<\/?[a-z]+[ >]|[\[{]\s*$)|(?:[;{}]|=>)\s*$/i;
  const statement = /^\s*(?:[\w.]+\s*(?:\(|=(?!=))|(?:return|echo|print|from|git|npm|sudo)\s)/;
  if (!rows.some(row => syntax.test(row)) && rows.filter(row => statement.test(row)).length < 2) return false;
  if (/^\s*(?:\/\*|#!)/m.test(text)) return true;
  const { lines } = parseBlocks(text.trim());
  if (lines.some(line => line.type === "PRE")) return false;
  // One # may be a comment. A title has an empty line below it.
  const markdown = lines.filter((line, index) => line.type === "H" ? line.level > 1 || lines[index + 1]?.text === ""
    : line.type !== "P" || formatsOf(line.text).rich).length;
  return markdown <= rows.filter(row => syntax.test(row) || statement.test(row)).length;
}

// Editing works on a flat list of items: { line }, { text }, { chip }, the pair
// { open, id } and { close, id } around a format, and { mark } for the selection.
export const isContent = (item: EditorItem) => item.text !== undefined || item.chip !== undefined;
export const markAt = (items: EditorItem[], name: string) => items.findIndex(item => item.mark === name);
const lineBefore = (items: EditorItem[], index: number) => items.findLastIndex((item, at) => at <= index && item.line);
function lineAfter(items: EditorItem[], index: number) {
  const next = items.findIndex((item, at) => at > index && item.line);
  return next < 0 ? items.length : next;
}

/** Drop empty formats, and move spaces at their edges outside, where Markdown allows them. */
export function tidy(source: EditorItem[]) {
  const items = source.filter(item => item.text !== "");
  for (let index = 0; index < items.length;) {
    const item = items[index];
    const step = item.open ? 1 : item.close ? -1 : 0;
    if (!step) { index++; continue; }
    let near = index + step;
    while (items[near]?.mark) near += step;
    const neighbor = items[near];
    const low = Math.min(index, near);
    if (neighbor?.id === item.id) {
      items.splice(Math.max(index, near), 1);
      items.splice(low, 1);
    } else {
      const space = !item.code && neighbor?.text !== undefined && (step < 0 ? /\s+$/ : /^\s+/).exec(neighbor.text)?.[0];
      if (!space) { index++; continue; }
      const rest = step < 0 ? neighbor.text!.slice(0, -space.length) : neighbor.text!.slice(space.length);
      const kept = rest ? [{ text: rest }] : [];
      if (step < 0) items.splice(near, index - near + 1, ...kept, item, { text: space }, ...items.slice(near + 1, index));
      else items.splice(index, near - index + 1, ...items.slice(index + 1, near), { text: space }, item, ...kept);
    }
    index = low - 1;
    while (index > 0 && items[index].mark) index--;
    if (index < 0) index = 0;
  }
  return items;
}

/** Canonical Markdown for the items, still folded, with the place of each line and mark. */
export function toSource(items: EditorItem[]) {
  const rows: Array<LineFormat & { items: EditorItem[]; text: string }> = [];
  for (const item of items) {
    if (item.line) rows.push({ ...item.line, items: [], text: "" });
    else {
      rows.at(-1)!.items.push(item);
      if (isContent(item)) rows.at(-1)!.text += item.text ?? CHIP;
    }
  }
  let source = "";
  const chips: Chip[] = [], marks: Record<string, number> = {}, lines: Array<{ start: number; end: number }> = [], counters = new Map<number, number>();
  rows.forEach((row, index) => {
    if (row.type === "LI") {
      const width = indentWidth(row.indent);
      for (const key of counters.keys()) if (key > width) counters.delete(key);
      if (!row.ordered) counters.delete(width);
      else {
        if (counters.has(width)) row.number = counters.get(width)! + 1;
        counters.set(width, row.number);
      }
    } else if (/^\S/.test(row.text) || row.type !== "P") counters.clear();
    if (index) source += needsBlankLine(rows[index - 1], row) ? "\n\n" : "\n";
    if (row.type === "PRE") {
      const longest = Math.max(0, ...[...row.text.matchAll(/`+|~+/g)].filter(([run]) => run[0] === row.fence[0]).map(([run]) => run.length));
      row.fence = row.fence[0].repeat(longest >= row.fence.length ? longest + 1 : row.fence.length);
    }
    source += row.type === "H" ? "#".repeat(row.level) + " " : row.type === "QUOTE" ? "> " : row.type === "HR" ? "---"
      : row.type === "PRE" ? row.fence + row.info + "\n"
      : row.type === "LI" ? row.indent + (row.ordered ? row.number + row.delimiter : "-") + " " : "";
    const start = source.length;
    for (const item of row.items) {
      if (item.mark) marks[item.mark] = source.length;
      else if (item.chip) {
        chips.push(item.chip);
        source += CHIP;
      } else source += item.text ?? item.open ?? item.close;
    }
    lines.push({ start, end: source.length });
    if (row.type === "PRE") source += "\n" + row.fence;
  });
  return { source, chips, marks, lines };
}

/** Replace the text of every chip with one character, so that it is edited as a unit. */
export function fold(text: string, tokens: ChipToken[], positions: number[] = []) {
  let source = "", end = 0;
  const folded = positions.slice();
  for (const token of tokens) {
    source += text.slice(end, token.at).replaceAll(CHIP, " ") + CHIP;
    end = token.at + token.text.length;
    positions.forEach((position, index) => {
      if (end <= position) folded[index] += 1 - token.text.length;
      else if (token.at < position) folded[index] += token.at - position;
    });
  }
  return { source: source + text.slice(end).replaceAll(CHIP, " "), positions: folded };
}

export function unfold({ source, chips }: { source: string; chips: Chip[] }, positions: number[] = []) {
  const parts = source.split(CHIP);
  let text = parts[0], at = parts[0].length;
  const tokens: ChipToken[] = [];
  const unfolded = positions.slice();
  chips.forEach((chip, index) => {
    const { token } = chip;
    tokens.push({ ...token, at: text.length });
    positions.forEach((position, key) => { if (position > at) unfolded[key] += token.text.length - 1; });
    text += token.text + parts[index + 1];
    at += 1 + parts[index + 1].length;
  });
  return { text, tokens, positions: unfolded };
}

/** Remove everything between the marks. Whole lines disappear, partial ones join. */
export function removeSelection(items: EditorItem[]) {
  const start = markAt(items, "start");
  let end = markAt(items, "end");
  // A triple click ends at the start of the next line without including it.
  let edge = end - 1;
  while (edge > start && !isContent(items[edge]) && !items[edge].line) edge--;
  if (edge > start && items[edge].line && items.slice(end, lineAfter(items, end)).some(isContent)) {
    items.splice(edge, 0, ...items.splice(end, 1));
    end = edge;
  }
  items.splice(start + 1, end - start - 1, ...items.slice(start + 1, end).filter(item => item.open || item.close));
  return items;
}

/** Formats that are open at `index`, outermost first. */
function openFormats(items: EditorItem[], index: number) {
  const open: EditorItem[] = [];
  for (const item of items.slice(lineBefore(items, index), index)) {
    if (item.open) open.push(item);
    else if (item.close) {
      const at = open.findIndex(other => other.id === item.id);
      if (at >= 0) open.splice(at, 1);
    }
  }
  return open;
}
const closing = (open: EditorItem[]): EditorItem[] => open.map(({ id, open, close, code }) => ({ id, close: close ?? open, code })).reverse();

export function insertText(items: EditorItem[], text: string) {
  let caret = markAt(items, "start");
  const at = lineBefore(items, caret);
  const { type } = items[at].line!;
  if (type === "HR") {
    items.splice(caret, 0, { line: { type: "P" } }, { text });
    return items;
  }
  if (type !== "PRE" && text.includes("\n")) {
    // A pasted block replaces the marker of an empty line and does not split a format.
    if (!items.slice(at, lineAfter(items, caret)).some(isContent)) items[at] = { line: { type: "P" } };
    const open = openFormats(items, caret);
    items.splice(caret, 0, ...closing(open));
    caret += open.length;
    const end = markAt(items, "end");
    items.splice((end >= 0 ? end : caret) + 1, 0, ...open);
  }
  items.splice(caret, 0, { text });
  return items;
}

export function insertNewline(items: EditorItem[]) {
  const caret = markAt(items, "start");
  const at = lineBefore(items, caret);
  const { line } = items[at] as { line: LineFormat };
  const until = lineAfter(items, caret);
  const plain: EditorItem = { line: { type: "P" } };
  if (line.type === "HR") items.splice(caret, 0, plain);
  else if (line.type === "PRE") {
    const last = items.slice(at, caret).findLast(isContent);
    // A second empty line at the end leaves the code block.
    if (last?.text?.endsWith("\n") && !items.slice(caret, until).some(isContent)) {
      last.text = last.text!.slice(0, -1);
      items.splice(caret, 0, plain);
    } else items.splice(caret, 0, { text: "\n" });
  } else if (line.type !== "P" && line.type !== "H" && !items.slice(at, until).some(isContent)) items[at] = plain;
  else {
    const open = openFormats(items, caret);
    items.splice(caret, 0, ...closing(open), line.type === "H" ? plain : { line: { ...line } }, ...open);
  }
  return items;
}

/** Backspace at the start of a line. Returns nothing when there is a character to delete. */
export function mergeBackward(items: EditorItem[]) {
  const caret = markAt(items, "start");
  const at = lineBefore(items, caret);
  if (items.slice(at, caret).some(isContent)) return;
  const { type } = items[at].line!;
  const empty = !items.slice(at, lineAfter(items, caret)).some(isContent);
  if (type !== "P" && (type !== "PRE" || empty)) items[at] = { line: { type: "P" } };
  else if (at > 0) {
    const above = lineBefore(items, at - 1);
    const blank = !items.slice(above, at).some(isContent);
    if (items[above].line!.type === "HR" || (type === "PRE" && blank)) items.splice(above, at - above);
    else if (type !== "PRE") items.splice(at, 1);
  }
  return items;
}

export function mergeForward(items: EditorItem[]) {
  const caret = markAt(items, "end");
  const next = lineAfter(items, caret);
  if (items.slice(caret, next).some(isContent)) return;
  if (next < items.length) {
    const own = lineBefore(items, caret);
    if (items[own].line!.type === "HR") items[own] = { line: { type: "P" } };
    else if (items[next].line!.type !== "PRE") items.splice(next, 1);
  }
  return items;
}

export function removeCharacter(items: EditorItem[], step: number) {
  const from = markAt(items, step < 0 ? "start" : "end");
  let index = from + step;
  while (items[index] && !isContent(items[index])) index += step;
  const item = items[index];
  if (item?.chip) items.splice(index, 1);
  else if (item) {
    const letters = [...new Intl.Segmenter().segment(item.text!)].map(part => part.segment);
    letters.splice(step < 0 ? -1 : 0, 1);
    item.text = letters.join("");
  }
  return items;
}

export function toggleFormat(items: EditorItem[], open: string) {
  const start = markAt(items, "start"), end = markAt(items, "end");
  if (items.slice(start, end).some(item => item.line) || !items.slice(start, end).some(isContent)) return;
  const until = openFormats(items, end);
  const current = openFormats(items, start).find(item => item.open === open && until.some(other => other.id === item.id));
  if (current) return items.filter(item => item.id !== current.id);
  const id = {};
  items.splice(end, 0, { id, close: open });
  items.splice(start + 1, 0, { id, open });
  return items;
}

/** The Markdown of the selected part, with complete formats and line markers. */
export function selectedItems(items: EditorItem[]) {
  const start = markAt(items, "start"), end = markAt(items, "end");
  const first = lineBefore(items, start);
  const keepsMarker = !items.slice(first, start).some(isContent) && end >= lineAfter(items, start) - 1;
  return items.slice(first, lineAfter(items, end)).flatMap((item, index): EditorItem[] => {
    const at = first + index;
    if (item.line) return at === first && !keepsMarker ? [{ line: { type: "P" } }] : at <= end ? [item] : [];
    return isContent(item) && (at < start || at > end) ? [] : [item];
  });
}
