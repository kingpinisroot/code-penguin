// PENGUIN: neutralize terminal control sequences in untrusted text.
//
// Model output, tool results, MCP metadata and workspace files may contain
// escape sequences that a terminal would execute: OSC 52 clipboard writes,
// OSC 8 links with a misleading label, cursor movement that hides or rewrites
// earlier lines. sanitizeTerminalText removes every such sequence (7-bit ESC
// forms and 8-bit C1 forms) and all other control characters, keeping line
// feeds and tabs. A carriage return becomes a line feed so it cannot overwrite
// text that was already shown. Sanitize before truncating: the result never
// contains a partial sequence.
//
// tui/src/terminalText.ts is a byte-identical copy, because the TUI package
// ships only its own sources; a test keeps the two in sync.

const ESC = 0x1b;
const BEL = 0x07;
const C1_CSI = 0x9b;
const C1_ST = 0x9c;
// C1 openers of control strings: DCS, SOS, OSC, PM, APC.
const C1_STRINGS = new Set([0x90, 0x98, 0x9d, 0x9e, 0x9f]);
const MAX_VALUE_DEPTH = 64;

export function sanitizeTerminalText(input: string): string {
  let output = "";
  let index = 0;
  while (index < input.length) {
    const code = input.charCodeAt(index);
    if (code === 0x0a || code === 0x09) {
      output += input[index++];
    } else if (code === 0x0d) {
      output += "\n";
      index += input.charCodeAt(index + 1) === 0x0a ? 2 : 1;
    } else if (code === ESC) {
      index = skipEscape(input, index + 1);
    } else if (code === C1_CSI) {
      index = skipControlSequence(input, index + 1);
    } else if (C1_STRINGS.has(code)) {
      index = skipControlString(input, index + 1);
    } else if (code < 0x20 || code === 0x7f || (code >= 0x80 && code <= 0x9f)) {
      index++;
    } else {
      output += input[index++];
    }
  }
  return output;
}

/** Sanitizes every string, including object keys, in a JSON-like value. */
export function sanitizeTerminalValue<T>(value: T, depth = 0): T {
  if (typeof value === "string") return sanitizeTerminalText(value) as T;
  if (value === null || typeof value !== "object") return value;
  if (depth >= MAX_VALUE_DEPTH) return (Array.isArray(value) ? [] : {}) as T;
  if (Array.isArray(value)) return value.map((item) => sanitizeTerminalValue(item, depth + 1)) as T;
  const result: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    result[sanitizeTerminalText(key)] = sanitizeTerminalValue(item, depth + 1);
  }
  return result as T;
}

function skipEscape(input: string, start: number): number {
  if (start >= input.length) return start;
  const next = input[start];
  if (next === "[") return skipControlSequence(input, start + 1);
  if (next === "]" || next === "P" || next === "X" || next === "^" || next === "_") {
    return skipControlString(input, start + 1);
  }
  // Other escapes: optional intermediates (0x20-0x2f), then one final byte.
  let index = start;
  while (index < input.length && inRange(input.charCodeAt(index), 0x20, 0x2f)) index++;
  if (index < input.length && inRange(input.charCodeAt(index), 0x30, 0x7e)) index++;
  return index;
}

/** CSI: parameter and intermediate bytes (0x20-0x3f), then a final byte (0x40-0x7e). */
function skipControlSequence(input: string, start: number): number {
  let index = start;
  while (index < input.length && inRange(input.charCodeAt(index), 0x20, 0x3f)) index++;
  if (index < input.length && inRange(input.charCodeAt(index), 0x40, 0x7e)) index++;
  return index;
}

/** OSC, DCS, SOS, PM and APC run to BEL or a string terminator; unterminated ones to the end. */
function skipControlString(input: string, start: number): number {
  for (let index = start; index < input.length; index++) {
    const code = input.charCodeAt(index);
    if (code === BEL || code === C1_ST) return index + 1;
    if (code === ESC && input[index + 1] === "\\") return index + 2;
  }
  return input.length;
}

function inRange(code: number, low: number, high: number): boolean {
  return code >= low && code <= high;
}
