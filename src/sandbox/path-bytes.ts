// Linux filenames are bytes. Keep path.join, deny rules, Map keys and worker messages on strings, but never
// substitute U+FFFD for undecodable bytes: that could select another file. Only convert back at OS boundaries.
import { isUtf8 } from "node:buffer";
import { nativeFs as fs, nativeFsSync } from "./native-fs.js";

/**
 * Valid UTF-8 stays ordinary text. In a malformed run of non-ASCII bytes, store each byte as an unpaired
 * low surrogate DC80..DCFF. These never occur in valid UTF-8. ASCII (notably '/', '.' and deny prefixes)
 * stays literal, so decoding a full path and joining decoded names give the same keys.
 */
export function pathText(bytes: Buffer): string {
  if (isUtf8(bytes)) return bytes.toString();
  return bytes.toString("latin1").replace(/[\x80-\xff]+/g, (run) => {
    const raw = Buffer.from(run, "latin1");
    return isUtf8(raw) ? raw.toString() : run.replace(/./g, (byte) => String.fromCharCode(0xdc00 + byte.charCodeAt(0)));
  });
}

/** readdir with latin1 gives one code unit per byte, without allocating a Buffer per ordinary ASCII entry. */
export function entryName(raw: string): string {
  return /[^\x00-\x7f]/.test(raw) ? pathText(Buffer.from(raw, "latin1")) : raw;
}

/**
 * Use the normal string fast path whenever possible. Unicode mode skips paired surrogates, including in
 * paths containing both supplementary characters and escaped bytes. Refuse noncanonical inputs.
 */
export function fsPath(value: string): string | Buffer {
  if (value.isWellFormed()) return value;
  const bytes = Buffer.concat(value.split(/([\udc80-\udcff]+)/u).map((part, index) =>
    Buffer.from(part, index % 2 ? "latin1" : "utf8")));
  if (pathText(bytes) !== value) throw new Error("Cannot safely encode a sandbox path.");
  return bytes;
}

export async function realPath(target: string): Promise<string> {
  return pathText(await fs.realpath(fsPath(target), { encoding: "buffer" }));
}

export function realPathSync(target: string): string {
  return pathText(nativeFsSync.realpathSync.native(fsPath(target), { encoding: "buffer" }));
}

export async function readLink(target: string): Promise<string> {
  return pathText(await fs.readlink(fsPath(target), { encoding: "buffer" }));
}

export function listNamesSync(directory: string): string[] {
  return nativeFsSync.readdirSync(fsPath(directory), { encoding: "latin1" }).map(entryName);
}

export async function listNames(directory: string): Promise<string[]> {
  return (await fs.readdir(fsPath(directory), { encoding: "latin1" })).map(entryName);
}
