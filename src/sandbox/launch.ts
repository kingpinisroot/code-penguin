// PENGUIN: starts Bubblewrap with a prepared sandbox and holds it after its last mount, so the mounts can be compared
// with the scan (launch-check.ts) before the command runs.
//
// The only program Bubblewrap ever starts is a script inside the sandbox, and its content is sent last. If the options
// arrive incompletely, the check fails or the application ends, that script is missing or empty and nothing runs.
import { spawn, type ChildProcessByStdio } from "node:child_process";
import { once } from "node:events";
import { constants } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import path from "node:path";
import type { Duplex, Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import type { GitRedirects } from "./git-redirects.js";
import type { FolderCheck, MountCheck, WalkedFolders } from "./launch-check.js";
import { MAX_LAUNCH_OPTIONS } from "./mount-budget.js";
import type { MountViews } from "./mount-views.js";
import { nativeFs as fs, nativeFsSync } from "./native-fs.js";
import { fsPath } from "./path-bytes.js";

export const BWRAP = "/usr/bin/bwrap";
/** An empty file. Bubblewrap closes its content once it has made every mount before it. Both files lie in the sandbox's own /dev. */
const MOUNTED = "/dev/.sandbox-mounted";
/** Bubblewrap waits for the content of this one, then runs it with the command and its arguments. */
const START = "/dev/.sandbox-start";
const START_SCRIPT = '#!/bin/bash -p\n{\n  for f in /proc/self/fd/*; do\n    n=${f##*/}\n    case $n in ""|*[!0-9]*) ;; *) [ "$n" -gt 2 ] && eval "exec $n>&-" 2>/dev/null ;; esac\n  done\n  exec "$@"\n}\n';

export type ToolChild = ChildProcessByStdio<Writable | null, Readable, Readable>;

/** What the setup has to tell the check. Filled while the arguments are built. */
export interface LaunchRecord {
  /** Keeps Git's places for this sandbox. Without it nothing in the project is changed. */
  redirects?: GitRedirects;
  folders?: Omit<FolderCheck, "check">;
  mounts: MountCheck["folders"];
}

/** Number of values each Bubblewrap option takes. Mounts name their place in the sandbox last. */
const MOUNT_OPTIONS = new Map([["--tmpfs", 1], ["--bind", 2], ["--ro-bind", 2], ["--ro-bind-try", 2], ["--bind-fd", 2],
  ["--ro-bind-fd", 2], ["--ro-bind-data", 2], ["--proc", 1], ["--dev", 1]]);
const OTHER_OPTIONS = new Map([["--setenv", 2], ["--file", 2], ["--symlink", 2], ["--dir", 1], ["--remount-ro", 1], ["--chdir", 1],
  ["--hostname", 1], ["--cap-drop", 1], ["--seccomp", 1], ["--clearenv", 0], ["--new-session", 0], ["--die-with-parent", 0],
  ["--disable-userns", 0], ["--unshare-user", 0], ["--unshare-pid", 0], ["--unshare-ipc", 0], ["--unshare-uts", 0],
  ["--unshare-cgroup", 0], ["--unshare-net", 0], ["--", 0]]);

/** The mounts that lie in a host folder, by that folder, with the identity the scan gave it. */
export function mountsInHostFolders(args: readonly string[], views: MountViews, walked: WalkedFolders): MountCheck["folders"] {
  /** Position of the last mount at each place. */
  const mounts = new Map<string, number>();
  for (let index = 0; index < args.length;) {
    const option = args[index]!;
    const values = MOUNT_OPTIONS.get(option) ?? OTHER_OPTIONS.get(option);
    if (values === undefined) throw new Error(`Unknown sandbox option: ${option}`);
    if (MOUNT_OPTIONS.has(option)) mounts.set(args[index + values]!, index);
    index += values + 1;
  }
  const folders = new Map<string, { host: string; names: string[] }>();
  for (const [visible, position] of mounts) {
    const parent = path.dirname(visible);
    const folder = folders.get(parent);
    const host = folder?.host ?? views.hostOf(parent);
    if (host === undefined) continue;
    // A later mount on a folder above it covers this one.
    let above = parent;
    while (above !== "/" && (mounts.get(above) ?? -1) < position) above = path.dirname(above);
    if (above !== "/") continue;
    if (folder) folder.names.push(path.basename(visible));
    else folders.set(parent, { host, names: [path.basename(visible)] });
  }
  const wanted = new Map([...folders.values()].map(({ host }) => [host, -1]));
  for (const [index, host] of walked.paths.entries()) if (wanted.has(host)) wanted.set(host, index);
  return [...folders].map(([visible, { host, names }]) => {
    const index = wanted.get(host)!;
    return { visible, names, ...(index < 0 ? {} : { dev: walked.stamps[3 * index]!, ino: walked.stamps[3 * index + 1]! }) };
  });
}

// Linux x86_64 UAPI syscall numbers and classic BPF opcodes from linux/filter.h.
function seccompFilter(): Buffer {
  const ld = 0x20, jeq = 0x15, jset = 0x45, ret = 0x06;
  const deny = 0x00050001, allow = 0x7fff0000, kill = 0x80000000;
  const instructions = [
    [ld, 0, 0, 4], [jeq, 1, 0, 0xc000003e], [ret, 0, 0, kill], // AUDIT_ARCH_X86_64
    [ld, 0, 0, 0], [jset, 0, 1, 0x40000000], [ret, 0, 0, kill], // reject x32 ABI
    ...[101, 248, 249, 250, 272, 298, 308, 321, 323, 425, 426, 427].flatMap((call) =>
      [[jeq, 0, 1, call], [ret, 0, 0, deny]]),
    [jeq, 0, 4, 41], // socket(); permit AF_INET and AF_INET6 only
    [ld, 0, 0, 16], [jeq, 2, 0, 2], [jeq, 1, 0, 10], [ret, 0, 0, deny],
    [ret, 0, 0, allow],
  ];
  const buffer = Buffer.alloc(instructions.length * 8);
  for (const [index, [code, yes, no, value]] of instructions.entries()) {
    buffer.writeUInt16LE(code, index * 8);
    buffer.writeUInt8(yes, index * 8 + 2);
    buffer.writeUInt8(no, index * 8 + 3);
    buffer.writeUInt32LE(value, index * 8 + 4);
  }
  return buffer;
}

export interface Launch {
  command: string;
  argv: readonly string[];
  /** From `linuxSandboxArgs`, with the descriptors and file contents it asked for. */
  args: readonly string[];
  handles: FileHandle[];
  data: readonly string[];
  variables: readonly string[];
  stdin: "ignore" | "pipe";
}

/** Bubblewrap between its last mount and the command. */
export interface HeldSandbox {
  child: ToolChild;
  /** The prepared root of the sandbox, seen from the host; settles once everything is mounted or Bubblewrap has failed. */
  mounted: Promise<string>;
  /** Let the command run. */
  release(): void;
  /** End it without running the command. Resolves with Bubblewrap's own error if it had ended already. */
  stop(): Promise<string | undefined>;
  /** Settles once no process of the sandbox is left. Its first one outlives Bubblewrap for a moment, with what the command started. */
  ended(): Promise<void>;
  /** End all of them now, for the end of the application. */
  kill(): void;
}

/** When a process started, in the kernel's count; undefined once it has ended. */
function startOf(pid: number): string | undefined {
  try {
    const stat = nativeFsSync.readFileSync(`/proc/${pid}/stat`, "latin1");
    const [state, ...fields] = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return state === "Z" || state === "X" ? undefined : fields[18];
  } catch { return undefined; }
}

/** Everything the other side writes until it closes the descriptor. */
const received = (stream: Readable) => new Promise<string>((resolve) => {
  let text = "";
  // An empty stream closes even when nobody has read it.
  if (stream.closed) return resolve(text);
  stream.setEncoding("utf8").on("data", (chunk: string) => { text += chunk; }).on("error", () => {}).on("close", () => resolve(text));
});

/** Start Bubblewrap. Adds a handle to `handles`; the caller closes them all once this has returned. */
export async function holdSandbox({ command, argv, args, handles, data, variables, stdin }: Launch): Promise<HeldSandbox> {
  // Node would replace escaped bytes in argv or a string written to the pipe. Encode everything before
  // spawning: an invalid mount must never result in a partial argument stream or fewer protections.
  if (!command.isWellFormed() || argv.some((argument) => !argument.isWellFormed())) {
    throw new Error("Cannot pass a non-UTF-8 command or argument through the sandbox launcher.");
  }
  const [infoFd, mountedFd, startFd] = [0, 1, 2].map((offset) => 6 + handles.length + data.length + offset) as [number, number, number];
  // The script comes last, so whatever is missing at the end takes it along.
  if (args.at(-1) !== "--") throw new Error("Incomplete sandbox options.");
  const options = ["--info-fd", String(infoFd), ...args.slice(0, -1), ...variables,
    "--file", String(mountedFd), MOUNTED, "--perms", "0555", "--file", String(startFd), START];
  const line = ["--args", "4", "--", START, command, ...argv];
  if (options.length + line.length >= MAX_LAUNCH_OPTIONS) {
    throw new Error(`This project needs more protection than one command can have: ${options.length + line.length} Bubblewrap options, and ${MAX_LAUNCH_OPTIONS} is the limit. ` +
      "Many protected files, Git repositories or included Git configuration files cause this, and each counts again at every place that shows it. " +
      "Open a smaller folder, or take folders around the project out of sandbox.readPaths.");
  }
  if (options.some((argument) => argument.includes("\0"))) throw new Error("Invalid NUL in sandbox options.");
  const configuration = fsPath(options.join("\0") + "\0");
  const mountedData = data.map(fsPath);
  // Each --ro-bind-data needs its own child descriptor. Empty configs and the --file
  // placeholder (fd 5) can all read EOF from one host fd instead of separate socket pairs.
  const mountFds = handles.map(({ fd }) => fd);
  const empty = await fs.open("/dev/null", constants.O_RDONLY);
  handles.push(empty);
  const child = spawn(BWRAP, line, {
    stdio: [stdin, "pipe", "pipe", "pipe", "pipe", empty.fd, ...mountFds, ...mountedData.map((content) => content === "" ? empty.fd : "pipe" as const),
      "pipe", "pipe", "pipe"],
    env: { PATH: "/usr/bin:/bin", LANG: "C.UTF-8" },
    detached: true,
  }) as ToolChild;
  // On EMFILE Node returns a child without pipes and emits 'error' on the next tick.
  // once also listens for that error, before any access to stdio can throw.
  await once(child, "spawn");
  let report: Promise<string> | undefined;
  let exit: () => void;
  const exited = new Promise<void>((resolve) => { exit = resolve; });
  // Node discards output nobody reads once the process has ended, so this has to be asked for right then.
  const ended = () => {
    report = received(child.stderr);
    exit();
  };
  child.once("exit", ended);
  // Node types only the first five descriptors; the others follow in the order given above.
  const stdio: ReadonlyArray<Writable | Readable | null | undefined> = child.stdio;
  const send = (fd: number, content: string | Buffer) => {
    const pipe = stdio[fd] as Writable;
    pipe.on("error", () => {});
    pipe.end(content);
  };
  const info = received(stdio[infoFd] as Readable), ready = received(stdio[mountedFd] as Readable);
  const start = stdio[startFd] as Duplex;
  start.on("error", () => {});
  // The launcher cannot run the target until it successfully loads the filter.
  send(3, seccompFilter());
  send(4, configuration);
  for (const [index, content] of mountedData.entries()) if (content !== "") send(6 + mountFds.length + index, content);
  send(mountedFd, "");

  const running = () => child.exitCode === null && child.signalCode === null;
  /** The first process in the sandbox. All others in there end with it. */
  let first: { pid: number; start: string | undefined } | undefined;
  const left = () => first?.start !== undefined && startOf(first.pid) === first.start;
  return {
    child,
    mounted: Promise.all([info, ready]).then(async ([text]) => {
      const pid = /"child-pid":\s*(\d+)/.exec(text)?.[1];
      if (pid) first = { pid: Number(pid), start: startOf(Number(pid)) };
      const root = `/proc/${pid ?? "none"}/root/newroot`;
      // Bubblewrap closes this file when it has reached it, but also when it fails before. Then it is about to end.
      await fs.lstat(root + MOUNTED).catch(async (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") await Promise.race([exited, delay(1_000, undefined, { ref: false })]);
        throw error;
      });
      return root;
    }),
    release: () => {
      if (!running()) throw new Error("Bubblewrap ended unexpectedly.");
      child.off("exit", ended);
      start.end(START_SCRIPT);
    },
    stop: async () => {
      // The whole group at once; its inner process waits for the script.
      if (running()) try { process.kill(-child.pid!, "SIGKILL"); } catch { /* it has just ended */ }
      await exited;
      const errors = (await report!).trim();
      for (const stream of stdio) stream?.destroy();
      return child.exitCode === null ? undefined : errors || `Bubblewrap ended with code ${child.exitCode}.`;
    },
    ended: async () => {
      if (running()) await once(child, "exit");
      for (let wait = 1; left(); wait = Math.min(2 * wait, 50)) await delay(wait);
    },
    kill: () => {
      for (const pid of [-child.pid!, ...(left() ? [first!.pid] : [])]) try { process.kill(pid, "SIGKILL"); } catch { /* it has ended */ }
      for (let waited = 0; left() && waited < 1_000; waited++) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1);
    },
  };
}

/** Sandboxes whose command may still run. */
const active = new Set<{ held: HeldSandbox; redirects: GitRedirects }>();
let watchesExit = false;

/** Put right what the command left in Git's places as soon as it has ended, or before the application does. */
export async function settle(held: HeldSandbox, redirects: GitRedirects): Promise<readonly string[]> {
  const entry = { held, redirects };
  active.add(entry);
  if (!watchesExit) process.on("exit", () => {
    for (const { held } of active) held.kill();
    for (const { redirects } of active) try { redirects.restoreSync(); } catch { /* the next command tries again */ }
  });
  watchesExit = true;
  await held.ended();
  try {
    const messages = await redirects.restore();
    active.delete(entry);
    return messages;
  } catch (error) {
    // It is tried again before the application ends.
    return [`Cannot check Git's files after the command: ${error instanceof Error ? error.message : String(error)}`];
  }
}
