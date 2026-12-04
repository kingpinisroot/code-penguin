// PENGUIN: small filesystem helpers built on node:fs/promises.
import { access, mkdir, readFile } from "node:fs/promises";
import { constants } from "node:fs";

export async function fileExists(p: string): Promise<boolean> {
  try {
    await access(p, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

export async function readTextFile(p: string): Promise<string> {
  return readFile(p, "utf8");
}

export async function ensureDir(p: string): Promise<void> {
  await mkdir(p, { recursive: true });
}
