// Live Markdown for the chat composer. The textarea keeps the Markdown source at
// all times. This editor is a view of it: every edit turns the DOM into a list of
// items, changes that list, writes Markdown, and patches only the nodes that differ.
const CHIP = "\uFFFC";
const PLACEHOLDER = "\u200b";
const PUNCTUATION = /[!-/:-@[-`{-~\p{P}\p{S}]/u;
const LINK = /\[((?:\\.|[^[\]\\])+)\]\((https?:\/\/[^\s()<>\uFFFC]+(?:\([^\s()<>\uFFFC]*\)[^\s()<>\uFFFC]*)*)\)/iy;
const BARE_URL = /https?:\/\/[^\s<>*~`()[\]\uFFFC]+/iy;
const MAX_NESTING = 6;

const isSpace = char => char === undefined || /\s/.test(char);
const isPunctuation = char => char !== undefined && char !== CHIP && PUNCTUATION.test(char);
const isWord = char => char !== undefined && char !== CHIP && /[\p{L}\p{N}_]/u.test(char);
const indentWidth = indent => indent.replaceAll("\t", "    ").length;

function safeUrl(value) {
  try { return ["http:", "https:"].includes(new URL(value).protocol); } catch { return false; }
}

function runLength(text, index) {
  let end = index;
  while (text[end] === text[index]) end++;
  return end - index;
}

/** The code span or link that starts at `index`, if there is one. */
function atomAt(text, index, end, dead) {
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

function canOpen(text, index, size) {
  const before = text[index - 1], after = text[index + size];
  if (isSpace(after) || before === "/") return false;
  if (isPunctuation(after) && !isSpace(before) && !isPunctuation(before)) return false;
  // 2*3*4 is arithmetic, and snake_case is a name.
  if (text[index] === "*" && /\d/.test(before ?? "") && /\d/.test(after)) return false;
  return text[index] !== "_" || !isWord(before);
}

function canClose(text, index, size) {
  const before = text[index - 1], after = text[index + size];
  if (isSpace(before) || after === "/") return false;
  if (isPunctuation(before) && !isSpace(after) && !isPunctuation(after)) return false;
  return text[index] !== "_" || !isWord(after);
}

function closingAt(text, mark, from, end, dead) {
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

function emphasisAt(text, index, end, dead) {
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
function parseInline(text, takeChip, from = 0, end = text.length, depth = 0, inLink = false) {
  const nodes = [];
  const dead = new Set();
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

function parsePlain(text, takeChip) {
  return text.split(CHIP).flatMap((part, index) => [
    ...(index ? [{ chip: takeChip() }] : []), ...(part ? [{ text: part }] : []),
  ]);
}

/** Markdown needs an empty line here, or the next line joins the block before it. */
function needsBlankLine(previous, next) {
  if (next.type === "P") return ["LI", "QUOTE"].includes(previous.type) && /^\S/.test(next.text);
  return previous.type === "P" && previous.text !== "" &&
    (next.type === "HR" || (next.type === "LI" && next.ordered && next.number !== 1));
}

function parseLine(row, previous, inList, last, edited) {
  let match;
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
function parseBlocks(source, chips = [], carets = []) {
  const rows = [];
  let offset = 0;
  for (const text of source.split("\n")) {
    rows.push({ text, start: offset });
    offset += text.length + 1;
  }
  const touches = row => carets.some(caret => caret >= row.start && caret <= row.start + row.text.length);
  const lines = [];
  let chip = 0, inList = false;
  function add(line, row, lead = 0) {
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

function buildTree(lines, chips) {
  let used = 0;
  const takeChip = () => chips[used++];
  const blocks = [];
  let group;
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
      group.kids.push({ tag: "LI", data: {}, kids });
    } else if (type === "QUOTE") {
      if (group?.key !== "QUOTE") blocks.push(group = { key: "QUOTE", tag: "BLOCKQUOTE", data: {}, kids: [] });
      group.kids.push({ tag: "P", data: {}, kids });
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
function formatsOf(source, chips = []) {
  if (!/[#*_~`>[\]-]|^\s*\d+[.)]/m.test(source)) return { rich: false, any: false };
  const { lines } = parseBlocks(source, chips);
  const inline = nodes => nodes.some(node => node.data?.open);
  const rich = lines.some(line => !["P", "PRE"].includes(line.type) ||
    (line.type === "P" && !line.raw && inline(parseInline(line.text, () => ({})))));
  return { rich, any: rich || lines.some(line => line.type === "PRE") };
}

/** Whether a paste is one code snippet, rather than prose or a Markdown document. */
export function isCodePaste(text) {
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
const isContent = item => item.text !== undefined || item.chip !== undefined;
const markAt = (items, name) => items.findIndex(item => item.mark === name);
const lineBefore = (items, index) => items.findLastIndex((item, at) => at <= index && item.line);
function lineAfter(items, index) {
  const next = items.findIndex((item, at) => at > index && item.line);
  return next < 0 ? items.length : next;
}

/** Drop empty formats, and move spaces at their edges outside, where Markdown allows them. */
function tidy(source) {
  let items = source.filter(item => item.text !== "");
  for (let changed = true; changed;) {
    changed = false;
    for (let index = 0; index < items.length; index++) {
      const item = items[index];
      const step = item.open ? 1 : item.close ? -1 : 0;
      if (!step) continue;
      let near = index + step;
      while (items[near]?.mark) near += step;
      const neighbor = items[near];
      if (neighbor?.id === item.id) {
        items = items.filter((other, at) => at !== index && at !== near);
        changed = true;
        break;
      }
      const space = !item.code && neighbor?.text !== undefined && (step < 0 ? /\s+$/ : /^\s+/).exec(neighbor.text)?.[0];
      if (!space) continue;
      const rest = step < 0 ? neighbor.text.slice(0, -space.length) : neighbor.text.slice(space.length);
      const kept = rest ? [{ text: rest }] : [];
      if (step < 0) items.splice(near, index - near + 1, ...kept, item, { text: space }, ...items.slice(near + 1, index));
      else items.splice(index, near - index + 1, ...items.slice(index + 1, near), { text: space }, item, ...kept);
      changed = true;
      break;
    }
  }
  return items;
}

/** Canonical Markdown for the items, still folded, with the place of each line and mark. */
function toSource(items) {
  const rows = [];
  for (const item of items) {
    if (item.line) rows.push({ ...item.line, items: [], text: "" });
    else {
      rows.at(-1).items.push(item);
      if (isContent(item)) rows.at(-1).text += item.text ?? CHIP;
    }
  }
  let source = "";
  const chips = [], marks = {}, lines = [], counters = new Map();
  rows.forEach((row, index) => {
    if (row.type === "LI") {
      const width = indentWidth(row.indent);
      for (const key of counters.keys()) if (key > width) counters.delete(key);
      if (!row.ordered) counters.delete(width);
      else {
        if (counters.has(width)) row.number = counters.get(width) + 1;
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
function fold(text, tokens, positions = []) {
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

function unfold({ source, chips }, positions = []) {
  const parts = source.split(CHIP);
  let text = parts[0], at = parts[0].length;
  const tokens = [];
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
function removeSelection(items) {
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
function openFormats(items, index) {
  const open = [];
  for (const item of items.slice(lineBefore(items, index), index)) {
    if (item.open) open.push(item);
    else if (item.close) open.splice(open.findIndex(other => other.id === item.id), 1);
  }
  return open;
}
const closing = open => open.map(({ id, open, close, code }) => ({ id, close: close ?? open, code })).reverse();

function insertText(items, text) {
  let caret = markAt(items, "start");
  const at = lineBefore(items, caret);
  const { type } = items[at].line;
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
    items.splice(caret + 2, 0, ...open);
  }
  items.splice(caret, 0, { text });
  return items;
}

function insertNewline(items) {
  const caret = markAt(items, "start");
  const at = lineBefore(items, caret);
  const { line } = items[at];
  const until = lineAfter(items, caret);
  const plain = { line: { type: "P" } };
  if (line.type === "HR") items.splice(caret, 0, plain);
  else if (line.type === "PRE") {
    const last = items.slice(at, caret).findLast(isContent);
    // A second empty line at the end leaves the code block.
    if (last?.text?.endsWith("\n") && !items.slice(caret, until).some(isContent)) {
      last.text = last.text.slice(0, -1);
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
function mergeBackward(items) {
  const caret = markAt(items, "start");
  const at = lineBefore(items, caret);
  if (items.slice(at, caret).some(isContent)) return;
  const { type } = items[at].line;
  const empty = !items.slice(at, lineAfter(items, caret)).some(isContent);
  if (type !== "P" && (type !== "PRE" || empty)) items[at] = { line: { type: "P" } };
  else if (at > 0) {
    const above = lineBefore(items, at - 1);
    const blank = !items.slice(above, at).some(isContent);
    if (items[above].line.type === "HR" || (type === "PRE" && blank)) items.splice(above, at - above);
    else if (type !== "PRE") items.splice(at, 1);
  }
  return items;
}

function mergeForward(items) {
  const caret = markAt(items, "end");
  const next = lineAfter(items, caret);
  if (items.slice(caret, next).some(isContent)) return;
  if (next < items.length) {
    const own = lineBefore(items, caret);
    if (items[own].line.type === "HR") items[own] = { line: { type: "P" } };
    else if (items[next].line.type !== "PRE") items.splice(next, 1);
  }
  return items;
}

function removeCharacter(items, step) {
  const from = markAt(items, step < 0 ? "start" : "end");
  let index = from + step;
  while (items[index] && !isContent(items[index])) index += step;
  const item = items[index];
  if (item?.chip) items.splice(index, 1);
  else if (item) {
    const letters = [...new Intl.Segmenter().segment(item.text)].map(part => part.segment);
    letters.splice(step < 0 ? -1 : 0, 1);
    item.text = letters.join("");
  }
  return items;
}

function toggleFormat(items, open) {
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
function selectedItems(items) {
  const start = markAt(items, "start"), end = markAt(items, "end");
  const first = lineBefore(items, start);
  const keepsMarker = !items.slice(first, start).some(isContent) && end >= lineAfter(items, start) - 1;
  return items.slice(first, lineAfter(items, end)).flatMap((item, index) => {
    const at = first + index;
    if (item.line) return at === first && !keepsMarker ? [{ line: { type: "P" } }] : at <= end ? [item] : [];
    return isContent(item) && (at < start || at > end) ? [] : [item];
  });
}

export function mountComposerMarkdown({ $, notice, pendingContext, setContext, chipTokens, mintChip, store, rerender, replaceRange, focusComposer }) {
  const root = $("composer-markdown");
  const input = $("prompt");
  const toggle = $("markdown-toggle");
  const meta = new WeakMap();
  let active = false, composing = false, traveling = false;
  let key, override, placeholder;
  let shown = { text: "", tokens: [], start: 0, end: 0 };
  let undo = [], redo = [], lastEdit = { kind: "", at: 0 };

  // Rendering. Nodes come only from the parser above, never from markup in the text.
  function chipNode(chip) {
    if (chip.node) return chip.node;
    const { token } = chip;
    const known = [...root.querySelectorAll(".attachment-chip")].find(node => {
      const other = chipTokens.get(node);
      return other && other.file === token.file && other.skill === token.skill && other.excerpt === token.excerpt &&
        other.text === token.text && ("missing" in node.dataset) === Boolean(token.file?.missing);
    });
    chip.node = known ?? mintChip(token);
    chipTokens.set(chip.node, token);
    return chip.node;
  }
  const signature = ({ tag, data }) => JSON.stringify([tag, data]);
  function build(node) {
    if (node.text !== undefined) return document.createTextNode(node.text);
    if (node.chip) return chipNode(node.chip);
    const { tag, data } = node;
    const element = document.createElement(tag);
    if (tag === "A") {
      element.href = data.href;
      element.title = data.href;
    }
    if (tag === "OL") element.start = data.start;
    if (data.indent) element.dataset.depth = String(Math.min(5, Math.ceil(indentWidth(data.indent) / 2)));
    if (tag === "PRE") {
      element.spellcheck = false;
      if (data.info.trim()) element.dataset.language = data.info.trim();
    }
    meta.set(element, { ...data, signature: signature(node) });
    element.append(...node.kids.map(build));
    return element;
  }
  function matches(element, node) {
    if (node.text !== undefined) return element.nodeType === Node.TEXT_NODE && element.data === node.text;
    if (node.chip) return element === chipNode(node.chip);
    return meta.get(element)?.signature === signature(node) && element.childNodes.length === node.kids.length &&
      node.kids.every((kid, index) => matches(element.childNodes[index], kid));
  }
  function patch(element, node) {
    if (node.text !== undefined) {
      if (element.nodeType !== Node.TEXT_NODE) return false;
      if (element.data !== node.text) element.data = node.text;
      return true;
    }
    if (node.chip) return element === chipNode(node.chip);
    if (meta.get(element)?.signature !== signature(node)) return false;
    patchChildren(element, node.kids);
    return true;
  }
  function patchChildren(parent, kids) {
    const old = [...parent.childNodes];
    const limit = Math.min(old.length, kids.length);
    let head = 0, tail = 0;
    while (head < limit && matches(old[head], kids[head])) head++;
    while (tail < limit - head && matches(old.at(-1 - tail), kids.at(-1 - tail))) tail++;
    const rest = old[old.length - tail] ?? null;
    const placed = new Set();
    let previous = old[head - 1] ?? null;
    const following = () => previous ? previous.nextSibling : parent.firstChild;
    for (let index = head; index < kids.length - tail; index++) {
      const candidate = index < old.length - tail ? old[index] : undefined;
      const usable = candidate?.parentNode === parent && !placed.has(candidate) && patch(candidate, kids[index]);
      const node = usable ? candidate : build(kids[index]);
      if (following() !== node) parent.insertBefore(node, following());
      placed.add(node);
      previous = node;
    }
    while (following() !== rest) following().remove();
  }

  const isGroup = node => ["UL", "OL", "BLOCKQUOTE"].includes(node.nodeName);
  const lineElements = () => [...root.childNodes].flatMap(node =>
    isGroup(node) ? [...node.childNodes] : node.nodeName === "PRE" ? [node.firstChild ?? node] : [node]);

  // Reading. `points` holds the selection as [node, offset] pairs.
  function flatten(points = {}) {
    const items = [];
    const marks = Object.entries(points);
    function mark(node, offset) {
      for (const [name, [at, position]] of marks) if (at === node && position === offset) items.push({ mark: name });
    }
    function visit(node) {
      const token = chipTokens.get(node);
      if (token) items.push({ chip: { token, node } });
      else if (node.nodeType === Node.TEXT_NODE) {
        let from = 0;
        const add = to => {
          const text = node.data.slice(from, to).replaceAll(node === placeholder ? PLACEHOLDER : CHIP, "");
          if (text) items.push({ text });
        };
        for (const [name, [at, position]] of marks) {
          if (at !== node) continue;
          add(position);
          from = position;
          items.push({ mark: name });
        }
        add();
      } else if (node.nodeName !== "BR") {
        let { open, close } = meta.get(node) ?? {};
        const code = node.nodeName === "CODE";
        if (open && code) {
          const runs = new Set([...node.textContent.matchAll(/`+/g)].map(([run]) => run.length));
          while (runs.has(open.length)) open += "`";
          const pad = side => /^`|`$/.test(node.textContent.at(side) ?? "") ? " " : "";
          [open, close] = [open + pad(0), pad(-1) + open];
        }
        if (open) items.push({ open, close, code, id: node });
        node.childNodes.forEach((child, index) => { mark(node, index); visit(child); });
        mark(node, node.childNodes.length);
        if (open) items.push({ close, code, id: node });
      }
    }
    for (const block of root.childNodes) {
      const data = meta.get(block) ?? {};
      const { nodeName } = block;
      if (isGroup(block)) {
        block.childNodes.forEach((child, index) => {
          items.push({ line: nodeName === "BLOCKQUOTE" ? { type: "QUOTE" }
            : { type: "LI", ordered: nodeName === "OL", indent: data.indent ?? "", delimiter: data.delimiter ?? ".", number: (data.start ?? 1) + index } });
          visit(child);
        });
      } else {
        items.push({ line: /^H[1-6]$/.test(nodeName) ? { type: "H", level: Number(nodeName[1]) } : nodeName === "HR" ? { type: "HR" }
          : nodeName === "PRE" ? { type: "PRE", fence: data.fence ?? "```", info: data.info ?? "" } : { type: "P" } });
        visit(block);
      }
    }
    if (!items.length) items.push({ line: { type: "P" } });
    for (const name of ["start", "end"]) if (points[name] && markAt(items, name) < 0) items.push({ mark: name });
    return items;
  }

  /** Turn any browser position into one that belongs to a line. */
  function settle(node, offset, after) {
    for (let parent = node; parent && parent !== root; parent = parent.parentNode) {
      if (!chipTokens.has(parent)) continue;
      return [parent.parentNode, [...parent.parentNode.childNodes].indexOf(parent) + (after ? 1 : 0)];
    }
    if (node.nodeName === "BR") return [node.parentNode, [...node.parentNode.childNodes].indexOf(node)];
    while (node === root || isGroup(node) || node.nodeName === "PRE") {
      const child = node.childNodes[offset];
      const next = child ?? node.lastChild;
      if (!next) break;
      offset = child ? 0 : next.nodeType === Node.TEXT_NODE ? next.data.length : next.childNodes.length;
      node = next;
    }
    return [node, offset];
  }
  function selectionPoints(range) {
    if (!range) {
      const selection = getSelection();
      if (!selection.rangeCount) return;
      range = selection.getRangeAt(0);
    }
    if (!root.contains(range.startContainer) || !root.contains(range.endContainer)) return;
    const collapsed = range.startContainer === range.endContainer && range.startOffset === range.endOffset;
    const start = settle(range.startContainer, range.startOffset, false);
    return { start, end: collapsed ? start : settle(range.endContainer, range.endOffset, true) };
  }

  /** The DOM position `offset` characters into the source of a line. */
  function locate(line, offset) {
    let at = 0, found;
    function walk(parent) {
      const nodes = [...parent.childNodes].filter(node => node.nodeName !== "BR");
      nodes.forEach((node, index) => {
        if (found) return;
        const { open, close } = meta.get(node) ?? {};
        if (node.nodeType === Node.TEXT_NODE) {
          if (offset <= at + node.data.length) found = [node, Math.max(0, offset - at)];
          at += node.data.length;
        } else if (offset <= at) found = [parent, index];
        else if (!open) at++;
        else {
          at += open.length;
          walk(node);
          if (!found && offset < at + close.length) found = [node, node.childNodes.length];
          at += close.length;
        }
      });
      if (!found && parent === line) found = [parent, nodes.length];
    }
    walk(line);
    return found;
  }

  function select(start, end = start) {
    const elements = lineElements();
    const [from, to] = [start, end].map(point => locate(elements[point.line], point.offset));
    getSelection().setBaseAndExtent(...from, ...to);
    // Setting a selection does not scroll to it.
    const range = document.createRange();
    range.setStart(...to);
    const caret = range.getClientRects()[0] ?? elements[end.line].getBoundingClientRect();
    const box = root.getBoundingClientRect();
    if (caret.bottom > box.bottom - 5) root.scrollTop += caret.bottom - box.bottom + 8;
    else if (caret.top < box.top + 5) root.scrollTop -= box.top - caret.top + 8;
  }

  /** Draw a folded document and return its canonical form. */
  function draw(source, chips, carets) {
    let { lines, points } = parseBlocks(source, chips, carets);
    patchChildren(root, buildTree(lines, chips));
    let result = toSource(flatten());
    const positions = () => points.map(({ line, offset }) => Math.min(result.lines[line].end, result.lines[line].start + offset));
    if (result.source !== source) {
      ({ lines, points } = parseBlocks(result.source, result.chips, positions()));
      patchChildren(root, buildTree(lines, result.chips));
      result = toSource(flatten());
    }
    placeholder = undefined;
    return { result, points, ...unfold(result, positions()) };
  }

  function record(text, tokens, [start, end = start]) {
    shown = { text, tokens, start, end };
    if (input.value !== text || tokens.length || pendingContext().length) store(text, tokens);
    for (const [index, node] of [...root.querySelectorAll(".attachment-chip")].entries()) chipTokens.set(node, tokens[index]);
    if (input.selectionStart !== start || input.selectionEnd !== end) input.setSelectionRange(start, end);
  }
  function remember(kind) {
    const now = Date.now();
    if (kind !== "type" || lastEdit.kind !== "type" || now - lastEdit.at > 800) undo = [...undo.slice(-199), shown];
    lastEdit = { kind, at: now };
    redo = [];
  }

  /** Apply one edit: draw the changed items, then hand the Markdown to the textarea. */
  function commit(items, kind = "edit") {
    if (!items) return;
    const doc = toSource(tidy(items));
    const next = unfold(doc);
    if (next.text.length > input.maxLength && next.text.length > input.value.length) {
      notice("Message too long. Use up to 48000 characters.", "warning");
      return;
    }
    const caret = doc.marks.start ?? doc.source.length;
    const drawn = draw(doc.source, doc.chips, [caret, doc.marks.end ?? caret]);
    select(...drawn.points);
    remember(kind);
    record(drawn.text, drawn.tokens, drawn.positions);
    if (!drawn.text) rerender();
    input.dispatchEvent(new Event("input"));
  }
  function edit(change, { range, kind } = {}) {
    const items = flatten(selectionPoints(range) ?? { start: [root, -1], end: [root, -1] });
    const start = markAt(items, "start"), end = markAt(items, "end");
    const selected = items.slice(start, end).some(item => item.line || isContent(item));
    if (selected) removeSelection(items);
    // Selecting and deleting everything also removes the marker of the first line.
    if (selected && !items.some(isContent) && items.filter(item => item.line).length === 1) items[0] = { line: { type: "P" } };
    commit(change(items, selected), kind);
  }

  function erase(type, range) {
    const forward = type.endsWith("Forward");
    edit((items, selected) => selected ? items : (forward ? mergeForward : mergeBackward)(items) ?? eraseRange(range, forward), { kind: "erase" });
  }
  // The browser knows how far a word or a line reaches.
  function eraseRange(range, forward) {
    const items = flatten(selectionPoints(range));
    const start = markAt(items, "start"), end = markAt(items, "end");
    if (items.slice(start, end).some(item => item.line || isContent(item))) return removeSelection(items);
    return removeCharacter(flatten(selectionPoints()), forward ? 1 : -1);
  }

  function travel(from, to) {
    const next = from.pop();
    if (!next) return;
    to.push(shown);
    lastEdit = { kind: "", at: 0 };
    traveling = true;
    input.value = next.text;
    setContext(next.tokens);
    input.setSelectionRange(next.start, next.end);
    rerender();
    traveling = false;
    focusComposer();
    input.dispatchEvent(new Event("input"));
  }

  root.addEventListener("beforeinput", event => {
    const type = event.inputType;
    if (event.isComposing || type === "insertCompositionText") return;
    event.preventDefault();
    const range = event.getTargetRanges()[0];
    if (type === "historyUndo") travel(undo, redo);
    else if (type === "historyRedo") travel(redo, undo);
    else if (type === "formatBold" || type === "formatItalic") {
      commit(toggleFormat(flatten(selectionPoints()), type === "formatBold" ? "**" : "*"));
    } else if (type === "insertParagraph" || type === "insertLineBreak") edit(insertNewline);
    else if (type.startsWith("delete")) erase(type, range);
    else {
      const text = event.data ?? event.dataTransfer?.getData("text/plain");
      if (text) insert(text, type === "insertText" ? { kind: /\s/.test(text) ? "space" : "type" } : { range });
    }
  });
  function insert(text, options) {
    const clean = text.replace(/\r\n?/g, "\n").replaceAll(CHIP, "");
    edit(items => insertText(items, clean), options);
  }

  // Input methods write into the page themselves. Read along, and format afterwards.
  document.addEventListener("compositionstart", () => {
    composing = true;
    if (!active || document.activeElement !== root) return;
    const selection = getSelection();
    const { anchorNode: node, anchorOffset: offset } = selection;
    const before = node?.nodeType === Node.TEXT_NODE ? !offset && node.previousSibling : node?.childNodes[offset - 1];
    if (!selection.isCollapsed || !before || !meta.get(before)?.open) return;
    // Without a text node of its own, new text would continue the format in front of it.
    placeholder = document.createTextNode(PLACEHOLDER);
    before.after(placeholder);
    selection.collapse(placeholder, 1);
  });
  root.addEventListener("input", () => {
    if (!composing) return edit(items => items);
    const { text, tokens, positions } = unfold(toSource(tidy(flatten())), []);
    record(text, tokens, positions.length ? positions : [text.length]);
    input.dispatchEvent(new Event("input"));
  });
  document.addEventListener("compositionend", event => {
    composing = false;
    if (active && event.target === root) edit(items => items);
    else if (event.target === input || event.target === $("pending-attachments")) {
      input.dispatchEvent(new InputEvent("input", { inputType: "insertText" }));
    }
  });

  document.addEventListener("selectionchange", () => {
    if (!active || composing || document.activeElement !== root) return;
    const points = selectionPoints();
    if (!points) return;
    const doc = toSource(flatten(points));
    const [start, end] = unfold(doc, [doc.marks.start, doc.marks.end]).positions;
    if (input.selectionStart !== start || input.selectionEnd !== end) input.setSelectionRange(start, end);
  });

  /** Leave a format at the end of a line, where the browser has nowhere to go. */
  function stepOut() {
    const selection = getSelection();
    const { anchorNode: node, anchorOffset: offset } = selection;
    if (!selection.isCollapsed || node?.nodeType !== Node.TEXT_NODE || offset < node.data.length) return false;
    let edge = node;
    while (edge.parentNode !== root && meta.get(edge.parentNode)?.open && !edge.nextSibling) edge = edge.parentNode;
    if (edge === node || edge.nextSibling) return false;
    selection.collapse(edge.parentNode, edge.parentNode.childNodes.length);
    return true;
  }

  // Menus, history and sending listen on the textarea. Let them see each key first.
  root.addEventListener("keydown", event => {
    if (event.target !== root || composing || event.isComposing || event.keyCode === 229) return;
    const { key: pressed, code, ctrlKey, metaKey, altKey, shiftKey, repeat } = event;
    const copy = new KeyboardEvent("keydown", { bubbles: pressed === "Enter", cancelable: true, key: pressed, code, ctrlKey, metaKey,
      altKey, shiftKey, repeat, modifierAltGraph: event.getModifierState("AltGraph") });
    input.dispatchEvent(copy);
    if (copy.defaultPrevented) return event.preventDefault();
    if (pressed === "ArrowRight" && !ctrlKey && !metaKey && !altKey && !shiftKey && stepOut()) return event.preventDefault();
    if (!(ctrlKey || metaKey) || altKey) return;
    const letter = pressed.toLowerCase();
    if (letter !== "z" && letter !== "y") return;
    event.preventDefault();
    if (letter === "z" && !shiftKey) travel(undo, redo);
    else travel(redo, undo);
  });

  for (const type of ["copy", "cut"]) root.addEventListener(type, event => {
    const points = selectionPoints();
    if (!points || getSelection().isCollapsed) return;
    event.preventDefault();
    event.clipboardData.setData("text/plain", unfold(toSource(tidy(selectedItems(flatten(points))))).text);
    if (type === "cut") edit(items => items);
  });

  const folded = () => fold(input.value, pendingContext(), [input.selectionStart, input.selectionEnd]);
  const chipsOf = tokens => tokens.map(token => ({ token }));
  let checked = {};
  function formats() {
    const { source } = folded();
    const context = pendingContext();
    const tokens = context.length ? context : undefined;
    if (checked.source !== source || checked.tokens !== tokens) checked = { source, tokens, ...formatsOf(source, chipsOf(context)) };
    return checked;
  }
  function refreshToggle() {
    toggle.hidden = !active && !formats().any;
    const label = active ? "Show raw Markdown" : "Show formatted Markdown";
    if (toggle.ariaLabel === label) return;
    toggle.ariaLabel = toggle.title = label;
    toggle.querySelector("use").setAttribute("href", active ? "#i-raw" : "#i-markdown");
  }
  toggle.onclick = () => {
    override = active ? "raw" : "rich";
    rerender();
    focusComposer();
  };

  /**
   * `restore` opens another draft and `type` follows the user's own input. Both
   * format Markdown. `sync` is a change made by the app, and `keep` an edit in place.
   */
  function shouldFormat(nextKey, mode) {
    if (nextKey !== key || mode === "restore" || !input.value) override = undefined;
    const same = nextKey === key;
    key = nextKey;
    if (!input.value || override === "raw") return false;
    if (override === "rich" || (mode === "keep" && active && same)) return true;
    return mode === "restore" || mode === "type" ? formats().rich : active && same && formats().any;
  }

  return {
    root,
    get active() { return active; },
    /** Whether the user's last input in a plain draft completed some Markdown. */
    wants(inputType) {
      if (!input.value) override = undefined;
      refreshToggle();
      if (!inputType || composing || active || override === "raw") return false;
      return formats().rich || (inputType === "insertFromPaste" && formats().any);
    },
    /** Show the draft here if it is formatted. Otherwise the plain editors take over. */
    render(nextKey, mode) {
      const previous = key;
      const format = shouldFormat(nextKey, mode);
      if (!format) {
        active = false;
        root.hidden = true;
        root.replaceChildren();
        undo = [];
        redo = [];
        refreshToggle();
        return false;
      }
      if (!active || previous !== key) [undo, redo] = [[], []];
      else if (!traveling && shown.text !== input.value) remember("app");
      active = true;
      root.hidden = false;
      const { source, positions } = folded();
      const drawn = draw(source, chipsOf(pendingContext()), positions);
      record(drawn.text, drawn.tokens, drawn.positions);
      refreshToggle();
      return true;
    },
    focus(options) {
      root.focus(options);
      if (document.activeElement !== root) return;
      const { positions } = folded();
      const { lines } = toSource(flatten());
      select(...positions.map(position => {
        const line = Math.max(0, lines.findLastIndex(({ start }) => start <= position));
        return { line, offset: Math.min(position, lines[line].end) - lines[line].start };
      }));
    },
    /** Take a paste that contains Markdown, or any paste into the formatted editor. */
    paste(text) {
      if (!text) return false;
      if (active) {
        insert(text);
        return true;
      }
      if (override === "raw" || !formatsOf(text).any) return false;
      override = "rich";
      replaceRange({ start: input.selectionStart, end: input.selectionEnd }, text);
      return true;
    },
  };
}
