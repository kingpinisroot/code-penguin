import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { ownerIsAlive, processIdentity, withFileLock } from "../util/fileLock.js";

type Owner = { runId: string; pid: number; bootId?: string; startTime?: string; status?: string };

function leasePath(penguinHome: string, sessionId: string): string {
  if (!/^[a-z0-9][a-z0-9-]{0,127}$/i.test(sessionId)) throw new Error("Invalid session id.");
  return path.join(penguinHome, "runs", sessionId + ".json");
}

/** How long a lease that names no owner is respected, in case something is still writing it. */
const DAMAGED_GRACE_MS = 500;

/** The stored owner; undefined without a lease, "damaged" for a lease that names no owner (empty, cut off, not a lease). */
async function readOwner(file: string): Promise<Owner | "damaged" | undefined> {
  let raw: string;
  try { raw = await fs.readFile(file, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  try {
    const owner = JSON.parse(raw) as Partial<Owner> | null;
    if (typeof owner?.runId === "string" && Number.isInteger(owner.pid)) return owner as Owner;
  } catch { /* Damaged. */ }
  return "damaged";
}

/**
 * The owner whose process still runs. A damaged lease protects nobody: leases are renamed into place
 * complete, so it is what a crash left behind, and its chat must not stay blocked.
 */
async function liveOwner(file: string): Promise<Owner | undefined> {
  let owner = await readOwner(file);
  if (owner === "damaged") {
    const age = Date.now() - (await fs.stat(file).then(({ mtimeMs }) => mtimeMs, () => 0));
    if (age < DAMAGED_GRACE_MS) {
      await new Promise((resolve) => setTimeout(resolve, DAMAGED_GRACE_MS));
      owner = await readOwner(file);
    }
    if (owner === "damaged") return undefined;
  }
  if (owner && (owner.status === undefined || owner.status === "running") && await ownerIsAlive(owner)) return owner;
}

export async function sessionRunOwner(penguinHome: string, sessionId: string): Promise<string | undefined> {
  return (await liveOwner(leasePath(penguinHome, sessionId)))?.runId;
}

export async function claimSessionRun(penguinHome: string, sessionId: string, runId: string): Promise<
  { acquired: false; runId: string } | { acquired: true; release: () => Promise<void> }
> {
  const file = leasePath(penguinHome, sessionId);
  return withFileLock(file + ".lock", async () => {
    const previous = await liveOwner(file);
    if (previous) return { acquired: false, runId: previous.runId };
    const owner: Owner = { runId, pid: process.pid, ...await processIdentity(process.pid) };
    const temp = file + ".tmp." + randomUUID();
    try {
      // Flushed before the rename: after a power cut the name must not point at an empty file.
      const handle = await fs.open(temp, "wx", 0o600);
      try {
        await handle.writeFile(JSON.stringify(owner) + "\n");
        await handle.sync();
      } finally { await handle.close(); }
      await fs.rename(temp, file);
    } finally { await fs.rm(temp, { force: true }); }
    return {
      acquired: true,
      async release() {
        await withFileLock(file + ".lock", async () => {
          const current = await readOwner(file);
          if (current === "damaged" || current?.runId === runId) await fs.unlink(file);
        });
      },
    };
  });
}
