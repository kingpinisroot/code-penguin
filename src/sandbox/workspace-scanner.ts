// PENGUIN: runs the workspace scan and the launch checks in a worker thread and hands their findings to the sandbox setup.
//
// Fails closed: a scan counts only when the worker reported a complete one. A worker that cannot start, throws, exits or
// answers with anything else makes `scan` reject, and the command does not run.
import { Worker } from "node:worker_threads";
import type { CheckReport, FolderCheck, MountCheck } from "./launch-check.js";
import type { HardlinkGroups } from "./link-masks.js";
import type { ScanEvent, ScanFailure, ScanReport, ScanRequest } from "./workspace-scan.js";
import { scanWorkerSource } from "./workspace-scan-worker-source.js";

/** Scans at the same time; further ones wait. Each blocks one thread, as many as Node's own file system pool has. */
const MAX_WORKERS = 4;
/** An unused worker costs a few megabytes, starting one about as long as scanning a few thousand files. */
const IDLE_MS = 5 * 60_000;
/** `threadId` of a worker that has ended. */
const EXITED = -1;

function startScanWorker(): Worker {
  // Neither the environment nor the options of this process are needed in there.
  return scanWorkerSource === undefined
    ? new Worker(new URL("./workspace-scan-worker.ts", import.meta.url), { env: {} })
    : new Worker(scanWorkerSource, { eval: true, env: {}, execArgv: [] });
}

/**
 * A worker keeps to one kind of work. After waking up for a mere check a thread starts the next scan at a low CPU
 * frequency, which was measured to make each scan of a small project about 10 ms longer.
 */
type Task = "scan" | "check";

export class WorkspaceScanner {
  private readonly idle = new Map<Worker, { task: Task; timer: ReturnType<typeof setTimeout> }>();
  private readonly waiting: Array<() => void> = [];
  private active = 0;

  constructor(private readonly startWorker: () => Worker = startScanWorker) {}

  /**
   * Scan the workspace and pass each finding to `apply`, in the order the walk met them. Git folders and files keep
   * their inode number until `apply` has handled all of them. Rejects with the scan's own error after the findings before it.
   */
  async scan(request: ScanRequest, signal: AbortSignal | undefined, apply: (event: ScanEvent) => Promise<void> | void): Promise<HardlinkGroups> {
    return this.withWorker("scan", signal, async (worker) => {
      const report = await ask(worker, request, signal, isReport);
      for (const event of report.events) await apply(event);
      if (report.failure) throw restore(report.failure);
      if (!report.hardlinks) throw new Error("The sandbox's workspace inspection did not finish.");
      return report.hardlinks;
    });
  }

  /** Compare a prepared sandbox with the scan. Resolves with the path that no longer matches, if any. */
  async check(request: FolderCheck | MountCheck, signal?: AbortSignal): Promise<string | undefined> {
    return this.withWorker("check", signal, async (worker) => {
      const { moved, failure } = await ask(worker, request, signal, isCheckReport);
      if (failure !== undefined) throw new Error(failure);
      return moved;
    });
  }

  private async withWorker<T>(task: Task, signal: AbortSignal | undefined, use: (worker: Worker) => Promise<T>): Promise<T> {
    signal?.throwIfAborted();
    await this.takeTurn(signal);
    let worker: Worker | undefined;
    let done = false;
    try {
      worker = this.takeIdle(task) ?? this.start();
      const result = await use(worker);
      // Its exit closed the Git folders and files that had to stay open until now. A parked one would never answer again.
      if (worker.threadId === EXITED) throw new Error("The sandbox's workspace inspection ended unexpectedly.");
      done = true;
      return result;
    } finally {
      if (worker && done) this.park(worker, task);
      // Stops an unfinished scan at its next entry and closes everything the worker has open.
      else void worker?.terminate();
      this.passTurn();
    }
  }

  private start(): Worker {
    const worker = this.startWorker();
    // `ask` reports the errors of a running scan. Without a listener one between two scans would end the application.
    worker.on("error", () => {});
    worker.once("exit", () => this.forget(worker));
    return worker;
  }

  private takeIdle(task: Task): Worker | undefined {
    for (const [worker, parked] of this.idle) {
      if (parked.task !== task) continue;
      this.forget(worker);
      worker.ref();
      return worker;
    }
  }

  private park(worker: Worker, task: Task) {
    worker.postMessage("release");
    // Neither the thread nor the timer keeps the process alive.
    worker.unref();
    this.idle.set(worker, { task, timer: setTimeout(() => {
      this.forget(worker);
      void worker.terminate();
    }, IDLE_MS).unref() });
  }

  private forget(worker: Worker) {
    clearTimeout(this.idle.get(worker)?.timer);
    this.idle.delete(worker);
  }

  /** Take one of the places for running scans, or wait until a finished scan hands over its own. */
  private async takeTurn(signal: AbortSignal | undefined): Promise<void> {
    if (this.active < MAX_WORKERS) {
      this.active++;
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const next = () => {
        signal?.removeEventListener("abort", abort);
        resolve();
      };
      const abort = () => {
        this.waiting.splice(this.waiting.indexOf(next), 1);
        reject(signal!.reason);
      };
      this.waiting.push(next);
      signal?.addEventListener("abort", abort, { once: true });
    });
  }

  /** The place stays taken while it changes hands, so no new scan can slip in before the waiting one goes on. */
  private passTurn() {
    const next = this.waiting.shift();
    if (next) next();
    else this.active--;
  }
}

/** The scanner of this process. */
export const workspaceScanner = new WorkspaceScanner();

/** One request and its answer. Rejects as soon as the signal aborts, the worker fails or it ends. */
function ask<T>(worker: Worker, request: ScanRequest | FolderCheck | MountCheck, signal: AbortSignal | undefined,
  valid: (answer: unknown) => answer is T): Promise<T> {
  signal?.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const answered = (answer: unknown) => settle(() => valid(answer) ? resolve(answer) : reject(new Error("The sandbox's workspace inspection gave an invalid answer.")));
    const failed = (error: unknown) => settle(() => reject(new Error(
      `The sandbox's workspace inspection failed: ${error instanceof Error ? error.message : String(error)}`, { cause: error })));
    const ended = () => settle(() => reject(new Error("The sandbox's workspace inspection ended unexpectedly.")));
    const abort = () => settle(() => reject(signal!.reason));
    const settle = (finish: () => void) => {
      worker.off("message", answered).off("messageerror", failed).off("error", failed).off("exit", ended);
      signal?.removeEventListener("abort", abort);
      finish();
    };
    worker.on("message", answered).on("messageerror", failed).on("error", failed).on("exit", ended);
    signal?.addEventListener("abort", abort, { once: true });
    try { worker.postMessage(request); } catch (error) { failed(error); }
  });
}

function isReport(value: unknown): value is ScanReport {
  if (typeof value !== "object" || value === null) return false;
  const { events, hardlinks, failure } = value as Partial<ScanReport>;
  return Array.isArray(events) && (failure ? hardlinks === undefined && typeof failure.message === "string" : hardlinks instanceof Map);
}

function isCheckReport(value: unknown): value is CheckReport {
  if (typeof value !== "object" || value === null) return false;
  const { checked, moved, failure } = value as Partial<CheckReport>;
  return checked === true && [moved, failure].every((text) => text === undefined || typeof text === "string");
}

/** The scan's error as it was thrown in the worker, with the fields of a system error. */
function restore({ message, ...fields }: ScanFailure): Error {
  return Object.assign(new Error(message), Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)));
}
