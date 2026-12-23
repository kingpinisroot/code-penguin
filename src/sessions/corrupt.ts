// PENGUIN: reports session files that a listing had to leave out, without quoting their contents.
import fsPromises from "node:fs/promises";
import path from "node:path";
import { sanitizeTerminalText } from "../ui/terminalText.js";
import { SessionFileError } from "./log.js";
import { redactSecretsInString } from "./redaction.js";
import type { ListSessionsOptions } from "./index.js";

/** Files this process already warned about. Past the limit only `onCorrupt` still hears of new ones. */
const warned = new Set<string>();
const MAX_WARNED_FILES = 1000;

const errorCode = (error: unknown) => error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined;

/** Fixed wording and error codes only: the message of a JSON parser quotes the text it stumbled over. */
function reasonFor(error: unknown): string {
  if (error instanceof SessionFileError) return error.reason;
  const code = errorCode(error);
  return code ? `cannot be read (${code})` : "header has invalid values";
}

/** A listing could not use `file` because of `error`: tell the caller, and warn once per file. */
export async function reportCorruptSession(file: string, error: unknown,
  { onCorrupt, warnCorrupt = true }: Pick<ListSessionsOptions, "onCorrupt" | "warnCorrupt">): Promise<void> {
  // Deleted since the folder was read. A link that leads nowhere fails the same way, but is still there.
  if (errorCode(error) === "ENOENT" && !await fsPromises.lstat(file).catch(() => undefined)) return;
  const name = path.basename(file);
  const reason = reasonFor(error);
  onCorrupt?.({ id: name.slice(0, -".jsonl".length), file, reason });
  if (!warnCorrupt || warned.has(file) || warned.size >= MAX_WARNED_FILES) return;
  warned.add(file);
  // Anything can be a file name, so it is cleaned like other untrusted text.
  const shown = redactSecretsInString(sanitizeTerminalText(name).replace(/\s+/g, " "));
  console.warn(`warning: skipped session file ${shown}: ${reason}`);
}
