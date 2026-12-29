import { randomUUID } from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";

export interface ProcessOwner {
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

export async function processIdentity(pid: number): Promise<{ bootId: string; startTime: string; zombie?: true } | undefined> {
  try {
    const [bootId, stat] = await Promise.all([
      fs.readFile("/proc/sys/kernel/random/boot_id", "utf8"),
      fs.readFile(`/proc/${pid}/stat`, "utf8"),
    ]);
    const close = stat.lastIndexOf(")");
    const fields = stat.slice(close + 2).trim().split(/\s+/);
    const startTime = fields[19];
    return startTime ? { bootId: bootId.trim(), startTime, ...(fields[0] === "Z" ? { zombie: true } : {}) } : undefined;
  } catch {
    return undefined;
  }
}

export async function ownerIsAlive(owner: ProcessOwner): Promise<boolean> {
  if (!Number.isSafeInteger(owner.pid) || owner.pid <= 0) return false;
  const identity = await processIdentity(owner.pid);
  // A zombie still has its original start time and passes kill(pid, 0) until its parent reaps it.
  if (identity?.zombie) return false;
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

/** Parses an owner record; anything but an object with an integer pid and a string token is malformed. */
function parseOwner(raw: string): Owner | undefined {
  let value: unknown;
  try { value = JSON.parse(raw); }
  catch { return undefined; }
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const owner = value as Partial<Owner>;
  if (!Number.isInteger(owner.pid) || typeof owner.token !== "string") return undefined;
  return owner as Owner;
}

async function readOwnerRecord(lockPath: string): Promise<string | undefined> {
  return fs.readFile(path.join(lockPath, "owner.json"), "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined;
    throw error;
  });
}

type StaleCheck = { stale: boolean; record?: string };

/**
 * Whether the lock at `lockPath` may be reclaimed, with the owner record that
 * decision was based on. A missing or malformed record is stale only after a
 * grace period, so a lock that is being installed is never reclaimed.
 */
async function inspectLock(lockPath: string): Promise<StaleCheck> {
  let info: Awaited<ReturnType<typeof fs.stat>>;
  try {
    info = await fs.stat(lockPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { stale: true };
    throw error;
  }
  const record = await readOwnerRecord(lockPath);
  const owner = record === undefined ? undefined : parseOwner(record);
  if (!owner) return { stale: Date.now() - info.mtimeMs > STALE_GRACE_MS, record };
  return { stale: !await ownerIsAlive(owner), record };
}

async function isStalePath(lockPath: string): Promise<boolean> {
  return (await inspectLock(lockPath)).stale;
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
        const owner = parseOwner(raw);
        if (!owner) {
          if (Date.now() - info.mtimeMs <= STALE_GRACE_MS) return true;
          await fs.rm(entryPath, { force: true });
          continue;
        }
        if (await ownerIsAlive(owner)) return true;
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
    const checked = await inspectLock(lockPath);
    if (!checked.stale) return;
    const quarantinePath = recoveryPath(lockPath, "stale");
    try { await fs.rename(lockPath, quarantinePath); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    // The lock may have been released and acquired again between the check
    // and the rename. Only the exact record judged stale may be reclaimed; a
    // different or live owner gets its lock back.
    const moved = await inspectLock(quarantinePath);
    if (moved.record !== checked.record || !moved.stale) {
      await restoreLock(quarantinePath, lockPath);
      return;
    }
    await fs.rm(quarantinePath, { recursive: true, force: true });
    await removeAbandonedPending(lockPath);
  } finally {
    await fs.rm(markerPath, { force: true });
  }
}

/**
 * Moves a lock that was taken away by mistake back into place. If another
 * lock was installed meanwhile, the moved lock stays in quarantine, where it
 * blocks every acquirer until its live owner releases it.
 */
async function restoreLock(quarantinePath: string, lockPath: string): Promise<void> {
  try { await fs.rename(quarantinePath, lockPath); }
  catch (error) {
    if (!["EEXIST", "ENOTEMPTY", "ENOENT"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
  }
}

/** Removes `.pending-*` directories left behind by acquirers that died. */
async function removeAbandonedPending(lockPath: string): Promise<void> {
  const parent = path.dirname(lockPath);
  const prefix = `${path.basename(lockPath)}.pending-`;
  for (const entry of await fs.readdir(parent).catch(() => [] as string[])) {
    if (!entry.startsWith(prefix)) continue;
    const pendingPath = path.join(parent, entry);
    if (await isStalePath(pendingPath).catch(() => false)) {
      await fs.rm(pendingPath, { recursive: true, force: true });
    }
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

/**
 * Releases only this owner's lock. The lock is first moved to a private
 * quarantine name and its token checked there, where nobody else can change
 * it; a lock that turns out to belong to someone else is moved back.
 */
async function release(lockPath: string, owner: Owner): Promise<void> {
  const record = await readOwnerRecord(lockPath);
  if (record !== undefined && parseOwner(record)?.token === owner.token) {
    const quarantinePath = recoveryPath(lockPath, "stale");
    let moved = false;
    try {
      await fs.rename(lockPath, quarantinePath);
      moved = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (moved) {
      const current = await readOwnerRecord(quarantinePath);
      if (current === undefined || parseOwner(current)?.token !== owner.token) await restoreLock(quarantinePath, lockPath);
    }
  }
  const parent = path.dirname(lockPath);
  const name = `${path.basename(lockPath)}.stale-`;
  for (const entry of await fs.readdir(parent)) {
    if (!entry.startsWith(name)) continue;
    const quarantinePath = path.join(parent, entry);
    const current = await readOwnerRecord(quarantinePath).catch(() => undefined);
    // Malformed quarantines belong to nobody here; recovery reclaims them.
    if (current !== undefined && parseOwner(current)?.token === owner.token) {
      await fs.rm(quarantinePath, { recursive: true, force: true });
    }
  }
}

export async function withFileLock<T>(lockPath: string, action: () => Promise<T>, timeoutMs = 5_000): Promise<T> {
  const owner = await acquire(lockPath, timeoutMs);
  try { return await action(); }
  finally { await release(lockPath, owner); }
}

/** Runs `action` at once if the lock is free, and says whether it was. `owner` is this process with its `processIdentity`. */
export function tryFileLockSync(lockPath: string, owner: ProcessOwner, action: () => void): boolean {
  const { dir, base } = path.parse(lockPath);
  const isBlocked = () => fsSync.readdirSync(dir).some((entry) => entry.startsWith(`${base}.reap-`) || entry.startsWith(`${base}.stale-`));
  const pending = fsSync.mkdtempSync(`${lockPath}.pending-`);
  try {
    fsSync.writeFileSync(path.join(pending, "owner.json"), JSON.stringify({ ...owner, token: randomUUID() }), { mode: 0o600 });
    if (isBlocked()) return false;
    try { fsSync.renameSync(pending, lockPath); }
    catch { return false; }
  } finally {
    fsSync.rmSync(pending, { recursive: true, force: true });
  }
  try {
    if (isBlocked()) return false;
    action();
    return true;
  } finally {
    fsSync.rmSync(lockPath, { recursive: true, force: true });
  }
}
