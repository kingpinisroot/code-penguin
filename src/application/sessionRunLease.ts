import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { ownerIsAlive, processIdentity, withFileLock } from "../util/fileLock.js";

type Owner = { runId: string; pid: number; bootId?: string; startTime?: string; status?: string };

function leasePath(penguinHome: string, sessionId: string): string {
  if (!/^[a-z0-9][a-z0-9-]{0,127}$/i.test(sessionId)) throw new Error("Invalid session id.");
  return path.join(penguinHome, "runs", sessionId + ".json");
}

async function readOwner(file: string): Promise<Owner | undefined> {
  try { return JSON.parse(await fs.readFile(file, "utf8")) as Owner; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

async function liveOwner(file: string): Promise<Owner | undefined> {
  const owner = await readOwner(file);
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
      await fs.writeFile(temp, JSON.stringify(owner) + "\n", { mode: 0o600, flag: "wx" });
      await fs.rename(temp, file);
    } finally { await fs.rm(temp, { force: true }); }
    return {
      acquired: true,
      async release() {
        await withFileLock(file + ".lock", async () => {
          if ((await readOwner(file))?.runId === runId) await fs.unlink(file);
        });
      },
    };
  });
}
