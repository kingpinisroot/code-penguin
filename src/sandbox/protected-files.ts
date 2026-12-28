// PENGUIN: which files the deny rules protect, by inode: a hard link gives such a file a further name that no rule
// matches. Runs in the scan worker only.
import type { BigIntStats } from "node:fs";
import path from "node:path";
import { isInside } from "../util/pathContainment.js";
import { inPluginRoot, type DenyRules } from "./deny-rules.js";
import { nativeFsSync as fs } from "./native-fs.js";
import { fsPath, listNamesSync } from "./path-bytes.js";

type Identity = Pick<BigIntStats, "dev" | "ino">;

export const identity = ({ dev, ino }: Identity) => `${dev}:${ino}`;

/** Protected folders are not entered by a walk. In the folders a command sees they are looked through completely ... */
const MAX_VISIBLE = 100_000;
/** ... and elsewhere, such as in the account's home, only this far: a browser keeps tens of thousands of files there. */
const MAX_ELSEWHERE = 5_000;

export interface ProtectedPaths {
  /** Identities of the files with a protected name, as device and inode in turn. */
  files: BigUint64Array;
  /** Host paths of the protected folders the walks met. */
  folders: string[];
}

export class ProtectedFiles {
  private readonly files = new Set<string>();
  private readonly pairs: bigint[] = [];
  private readonly folders: string[] = [];
  /** Identities of files with several names in protected folders, once one was asked for. */
  private inFolders?: Set<string>;
  /** A protected folder in view that could not be looked through: any file might have a name in it. */
  unsearched?: string;

  constructor(private readonly rules: DenyRules, { files, folders }: ProtectedPaths = { files: new BigUint64Array(), folders: [] }) {
    for (let index = 0; index < files.length; index += 2) this.addFile({ dev: files[index]!, ino: files[index + 1]! });
    for (const folder of folders) this.addFolder(folder);
  }

  addFile(info: Identity): void {
    this.files.add(identity(info));
    this.pairs.push(info.dev, info.ino);
  }

  addFolder(host: string): void {
    // An active plugin lies in the protected state folder; its files are shown.
    if (!inPluginRoot(this.rules, host)) this.folders.push(host);
  }

  paths(): ProtectedPaths { return { files: BigUint64Array.from(this.pairs), folders: this.folders }; }

  /** Whether a file has a protected name in one of the walked folders. */
  isNamed(key: string): boolean { return this.files.has(key); }

  /** Whether a file with several names has one that a rule protects, as far as that can be told. */
  hasName(key: string): boolean {
    if (this.files.has(key)) return true;
    if (!this.inFolders) {
      this.inFolders = new Set();
      this.unsearched = this.collect(this.folders, MAX_VISIBLE);
      this.collect(this.rules.paths.filter((host) => !isInside("/proc", host) && !this.folders.some((folder) => isInside(folder, host))), MAX_ELSEWHERE);
    }
    return this.unsearched !== undefined || this.inFolders.has(key);
  }

  /** Breadth first, so that a limit leaves out the deepest files. Returns the first folder of which something was left out. */
  private collect(roots: readonly string[], limit: number): string | undefined {
    const queue = [...roots];
    const rootOf = (host: string) => roots.find((root) => isInside(root, host)) ?? host;
    let unsearched: string | undefined;
    for (const [index, host] of queue.entries()) {
      if (index >= limit) return unsearched ?? rootOf(host);
      try {
        const info = fs.lstatSync(fsPath(host), { bigint: true, throwIfNoEntry: false });
        if (info?.isDirectory()) {
          if (!inPluginRoot(this.rules, host)) for (const name of listNamesSync(host)) queue.push(path.join(host, name));
        } else if (info?.isFile() && info.nlink > 1n) this.inFolders!.add(identity(info));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") unsearched ??= rootOf(host);
      }
    }
    return unsearched;
  }
}
