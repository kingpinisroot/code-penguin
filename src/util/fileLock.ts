import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

interface ProcessOwner {
  pid: number;
  bootId?: string;
  startTime?: string;
}

interface Owner extends ProcessOwner {
  token: string;
}

const STALE_GRACE_MS = 500;
const recoveryPath = (lockPath: string, suffix: string) => `${lockPath}.${suffix}-${randomUUID()}`;

export class FileLockError extends Error {
  readonly code = "LOCKED";
}

export async function processIdentity(pid: number): Promise<{ bootId: string; startTime: string } | undefined> {
  try {
    const [bootId, stat] = await Promise.all([
      fs.readFile("/proc/sys/kernel/random/boot_id", "utf8"),
      fs.readFile(`/proc/${pid}/stat`, "utf8"),
    ]);
    const close = stat.lastIndexOf(")");
    const startTime = stat.slice(close + 2).trim().split(/\s+/)[19];
    return startTime ? { bootId: bootId.trim(), startTime } : undefined;
  } catch {
    return undefined;
  }
}

export async function ownerIsAlive(owner: ProcessOwner): Promise<boolean> {
  if (!Number.isSafeInteger(owner.pid) || owner.pid <= 0) return false;
  const identity = await processIdentity(owner.pid);
  if (identity && owner.bootId && owner.startTime) {
    return identity.bootId === owner.bootId && identity.startTime === owner.startTime;
  }
  try {
    process.kill(owner.pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function isStalePath(lockPath: string): Promise<boolean> {
  let info: Awaited<ReturnType<typeof fs.stat>>;
  try {
    info = await fs.stat(lockPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
    throw error;
  }
  const raw = await fs.readFile(path.join(lockPath, "owner.json"), "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (!raw) return Date.now() - info.mtimeMs > STALE_GRACE_MS;
  let owner: Owner;
  try { owner = JSON.parse(raw) as Owner; }
  catch { return Date.now() - info.mtimeMs > STALE_GRACE_MS; }
  return !Number.isInteger(owner.pid) || typeof owner.token !== "string" || !await ownerIsAlive(owner);
}

async function hasRecoveryBlocker(lockPath: string): Promise<boolean> {
  const parent = path.dirname(lockPath);
  const name = path.basename(lockPath);
  let entries: string[];
  try { entries = await fs.readdir(parent); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  for (const entry of entries) {
    const marker = entry.startsWith(`${name}.reap-`);
    const quarantine = entry.startsWith(`${name}.stale-`);
    if (!marker && !quarantine) continue;
    const entryPath = path.join(parent, entry);
    if (marker) {
      try {
        const [raw, info] = await Promise.all([
          fs.readFile(entryPath, "utf8"), fs.stat(entryPath),
        ]);
        let owner: Owner;
        try { owner = JSON.parse(raw) as Owner; }
        catch {
          if (Date.now() - info.mtimeMs <= STALE_GRACE_MS) return true;
          await fs.rm(entryPath, { force: true });
          continue;
        }
        if (Number.isInteger(owner.pid) && typeof owner.token === "string" && await ownerIsAlive(owner)) return true;
        await fs.rm(entryPath, { force: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      continue;
    }
    if (!await isStalePath(entryPath)) return true;
    await fs.rm(entryPath, { recursive: true, force: true });
  }
  return false;
}

async function tryRemoveStaleLock(lockPath: string): Promise<void> {
  const identity = await processIdentity(process.pid);
  const reaper: Owner = { pid: process.pid, token: randomUUID(), ...(identity ?? {}) };
  const markerPath = recoveryPath(lockPath, "reap");
  await fs.writeFile(markerPath, JSON.stringify(reaper), { mode: 0o600, flag: "wx" });
  try {
    if (!await isStalePath(lockPath)) return;
    const quarantinePath = recoveryPath(lockPath, "stale");
    try { await fs.rename(lockPath, quarantinePath); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    if (await isStalePath(quarantinePath)) await fs.rm(quarantinePath, { recursive: true, force: true });
  } finally {
    await fs.rm(markerPath, { force: true });
  }
}

async function acquire(lockPath: string, timeoutMs: number): Promise<Owner> {
  const token = randomUUID();
  const identity = await processIdentity(process.pid);
  const owner: Owner = {
    pid: process.pid,
    token,
    ...(identity ? { bootId: identity.bootId, startTime: identity.startTime } : {}),
  };
  const deadline = Date.now() + timeoutMs;
  await fs.mkdir(path.dirname(lockPath), { recursive: true, mode: 0o700 });
  const pending = await fs.mkdtemp(lockPath + ".pending-");
  try {
    // Install a nonempty directory so waiters never see a partially written owner.
    await fs.writeFile(path.join(pending, "owner.json"), JSON.stringify(owner), { mode: 0o600 });
    for (;;) {
      if (!await hasRecoveryBlocker(lockPath)) {
        let installed = false;
        try {
          await fs.rename(pending, lockPath);
          installed = true;
        } catch (error) {
          if (!["EEXIST", "ENOTEMPTY"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
          await tryRemoveStaleLock(lockPath);
        }
        if (installed) {
          if (!await hasRecoveryBlocker(lockPath)) return owner;
          await release(lockPath, owner);
          await fs.mkdir(pending, { mode: 0o700 });
          await fs.writeFile(path.join(pending, "owner.json"), JSON.stringify(owner), { mode: 0o600 });
        }
      }
      if (Date.now() >= deadline) throw new FileLockError(`Timed out waiting for lock: ${lockPath}`);
      await new Promise((resolve) => setTimeout(resolve, 20 + Math.floor(Math.random() * 20)));
    }
  } finally {
    await fs.rm(pending, { recursive: true, force: true });
  }
}

async function release(lockPath: string, owner: Owner): Promise<void> {
  try {
    const current = JSON.parse(await fs.readFile(path.join(lockPath, "owner.json"), "utf8")) as Owner;
    if (current.token === owner.token) await fs.rename(lockPath, recoveryPath(lockPath, "stale"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const parent = path.dirname(lockPath);
  const name = `${path.basename(lockPath)}.stale-`;
  for (const entry of await fs.readdir(parent)) {
    if (!entry.startsWith(name)) continue;
    const quarantinePath = path.join(parent, entry);
    try {
      const current = JSON.parse(await fs.readFile(path.join(quarantinePath, "owner.json"), "utf8")) as Owner;
      if (current.token === owner.token) await fs.rm(quarantinePath, { recursive: true, force: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}

export async function withFileLock<T>(lockPath: string, action: () => Promise<T>, timeoutMs = 5_000): Promise<T> {
  const owner = await acquire(lockPath, timeoutMs);
  try { return await action(); }
  finally { await release(lockPath, owner); }
}
