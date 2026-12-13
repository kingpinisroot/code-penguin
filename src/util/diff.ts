// Bounded line diff producing unified-diff text.
//
// Myers' O((N+M)·D) algorithm runs on the region between the common prefix
// and suffix. When the edit distance exceeds `maxEdits`, the region is
// reported as one replaced block: still a correct diff, just not minimal.
// Memory is O(D²) integers for the backtracking trace.

export interface UnifiedDiff {
  /** Unified diff text starting at the first "@@" hunk header, or "" when equal. */
  hunks: string;
  additions: number;
  deletions: number;
}

type Kind = " " | "-" | "+";
type Op = { kind: Kind; line: string };
/** `index` points into the old file for " " and "-", into the new file for "+". */
type Step = { kind: Kind; index: number };

/** Split text into lines that keep their "\n"; a missing final newline stays visible. */
export function splitLines(text: string): string[] {
  if (!text) return [];
  const lines = text.split("\n").map((line) => `${line}\n`);
  if (text.endsWith("\n")) lines.pop();
  else lines[lines.length - 1] = lines[lines.length - 1].slice(0, -1);
  return lines;
}

function myers(a: number[], b: number[], maxEdits: number): Step[] | undefined {
  const n = a.length;
  const m = b.length;
  const max = n + m;
  const offset = max + 1;
  const v = new Int32Array(2 * max + 3);
  const trace: Int32Array[] = [];
  let found = false;
  for (let d = 0; d <= Math.min(max, maxEdits) && !found; d++) {
    // Only the diagonals -(d+1)..(d+1) are read when backtracking step d.
    trace.push(v.slice(offset - d - 1, offset + d + 2));
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1]) ? v[offset + k + 1] : v[offset + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) { x++; y++; }
      v[offset + k] = x;
      if (x >= n && y >= m) { found = true; break; }
    }
  }
  if (!found) return undefined;
  const ops: Step[] = [];
  let x = n;
  let y = m;
  for (let d = trace.length - 1; d >= 0; d--) {
    const snapshot = trace[d];
    const at = (k: number) => snapshot[k + d + 1];
    const k = x - y;
    const previousK = k === -d || (k !== d && at(k - 1) < at(k + 1)) ? k + 1 : k - 1;
    const previousX = at(previousK);
    const previousY = previousX - previousK;
    while (x > previousX && y > previousY) { ops.push({ kind: " ", index: x - 1 }); x--; y--; }
    if (d > 0) {
      if (x === previousX) ops.push({ kind: "+", index: previousY });
      else ops.push({ kind: "-", index: previousX });
    }
    x = previousX;
    y = previousY;
  }
  return ops.reverse();
}

/** Line-level edit script from `before` to `after`. */
function editScript(before: string[], after: string[], maxEdits: number): Op[] {
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) start++;
  let endBefore = before.length;
  let endAfter = after.length;
  while (endBefore > start && endAfter > start && before[endBefore - 1] === after[endAfter - 1]) { endBefore--; endAfter--; }
  const middleBefore = before.slice(start, endBefore);
  const middleAfter = after.slice(start, endAfter);
  const ids = new Map<string, number>();
  const id = (line: string) => { let value = ids.get(line); if (value === undefined) { value = ids.size; ids.set(line, value); } return value; };
  const raw = myers(middleBefore.map(id), middleAfter.map(id), maxEdits);
  const middle: Op[] = raw
    ? raw.map(({ kind, index }) => ({ kind, line: kind === "+" ? middleAfter[index] : middleBefore[index] }))
    : [...middleBefore.map((line) => ({ kind: "-" as const, line })), ...middleAfter.map((line) => ({ kind: "+" as const, line }))];
  return [
    ...before.slice(0, start).map((line) => ({ kind: " " as const, line })),
    ...middle,
    ...before.slice(endBefore).map((line) => ({ kind: " " as const, line })),
  ];
}

function render(op: Op): string {
  return op.line.endsWith("\n") ? `${op.kind}${op.line}` : `${op.kind}${op.line}\n\\ No newline at end of file\n`;
}

const range = (start: number, length: number) => length === 1 ? `${start}` : `${length === 0 ? start - 1 : start},${length}`;

/** Unified diff hunks between two texts, with `context` lines around each change. */
export function unifiedDiff(before: string, after: string, context = 3, maxEdits = 1000): UnifiedDiff {
  const ops = editScript(splitLines(before), splitLines(after), maxEdits);
  let additions = 0;
  let deletions = 0;
  const changed: number[] = [];
  ops.forEach((op, index) => {
    if (op.kind === "+") additions++;
    if (op.kind === "-") deletions++;
    if (op.kind !== " ") changed.push(index);
  });
  if (!changed.length) return { hunks: "", additions: 0, deletions: 0 };
  // Positions (1-based) of each op in the old and new file.
  const oldLine: number[] = [];
  const newLine: number[] = [];
  let oldCursor = 1;
  let newCursor = 1;
  for (const op of ops) {
    oldLine.push(oldCursor);
    newLine.push(newCursor);
    if (op.kind !== "+") oldCursor++;
    if (op.kind !== "-") newCursor++;
  }
  const output: string[] = [];
  let index = 0;
  while (index < changed.length) {
    const first = Math.max(0, changed[index] - context);
    let last = changed[index];
    while (index + 1 < changed.length && changed[index + 1] - last <= 2 * context) last = changed[++index];
    index++;
    const end = Math.min(ops.length, last + context + 1);
    const slice = ops.slice(first, end);
    const oldLength = slice.filter((op) => op.kind !== "+").length;
    const newLength = slice.filter((op) => op.kind !== "-").length;
    output.push(`@@ -${range(oldLine[first], oldLength)} +${range(newLine[first], newLength)} @@\n`, ...slice.map(render));
  }
  return { hunks: output.join(""), additions, deletions };
}
