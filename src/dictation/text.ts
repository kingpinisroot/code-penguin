export const DICTIONARY_LIMITS = Object.freeze({ entries: 200, length: 80 });

export interface DictionaryEntry {
  /** How the word is written. */
  term: string;
  /** What the model writes instead, if it keeps getting it wrong. */
  heard?: string;
}

/** One entry per line: `Penguin`, or `pen win => Penguin` to replace a wrong spelling. The first entry for a word wins. */
export function parseDictionary(text: string): DictionaryEntry[] {
  const entries = new Map<string, DictionaryEntry>();
  for (const line of text.split("\n")) {
    const [left, ...rest] = line.split("=>").map((part) => part.replace(/[\x00-\x1f\x7f]/g, " ").trim());
    const term = rest.length ? rest.join(" ").trim() : left;
    const heard = rest.length ? left : undefined;
    if (!term || heard === "" || term.length > DICTIONARY_LIMITS.length || (heard?.length ?? 0) > DICTIONARY_LIMITS.length) continue;
    const key = (heard ?? term).toLowerCase();
    if (!entries.has(key)) entries.set(key, { term, ...(heard ? { heard } : {}) });
    if (entries.size === DICTIONARY_LIMITS.entries) break;
  }
  return [...entries.values()];
}

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function applyDictionary(text: string, entries: readonly DictionaryEntry[]): string {
  for (const { term, heard } of entries) {
    if (!heard) continue;
    text = text.replace(new RegExp(`(?<![\\p{L}\\p{N}_])${escaped(heard).replace(/\s+/g, "\\s+")}(?![\\p{L}\\p{N}_])`, "giu"), () => term);
  }
  return text;
}

// Only sounds that are not words in a supported language. "um" is a German
// preposition, so it counts only for English or between commas.
const FILLERS = "ähm+|äh+m?|öhm+|öh+|ehm+|uhm+|uh+|erm+|umm+|hmm+|euh+";

/** Remove hesitation sounds and repair the punctuation around them. */
export function removeFillers(text: string, language?: string): string {
  const sounds = language === "en" ? `${FILLERS}|um` : FILLERS;
  const start = text.trimStart();
  let clean = start
    .replace(/(?<=^|[.!?…]\s+|,\s*)um(?=,)/giu, "uh")
    // A sentence of its own.
    .replace(new RegExp(`(?<=^|[.!?…]\\s+)(?:${sounds})(?:\\.{3}|[.!?…])(?:\\s+|$)`, "giu"), "")
    // ", uh," keeps one comma.
    .replace(new RegExp(`,\\s*(?:${sounds})(?=,)`, "giu"), "")
    .replace(new RegExp(`(?<![\\p{L}\\p{N}_-])(?:${sounds})(?![\\p{L}\\p{N}_-])(?:\\.{3}|[,…])?\\s*`, "giu"), "")
    .replace(/[ \t]{2,}/g, " ").replace(/\s+([,.!?…])/g, "$1").trim();
  // A removed first word leaves the sentence without its capital letter.
  if (clean !== start.trim() && /^\p{Lu}/u.test(start)) clean = clean.replace(/^\p{Ll}/u, (letter) => letter.toUpperCase());
  return clean;
}
