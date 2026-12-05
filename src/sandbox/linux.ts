import { spawn, type ChildProcessByStdio } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type { Readable, Writable } from "node:stream";
import type { SandboxMode, SandboxNetwork } from "./index.js";

const BWRAP = "/usr/bin/bwrap";
const VISIBLE_WORKSPACE = "/workspace";
const MAX_ENTRIES = 150_000;
const MAX_MASKS = 2_000;

export const LINUX_ISOLATION = {
  namespaces: ["user", "mount", "PID", "IPC", "UTS", "cgroup"],
  capabilities: "dropped; no_new_privs set by Bubblewrap",
  seccomp: "amd64 filter for socket families, keyring, tracing, BPF, perf, io_uring and namespace entry",
  filesystem: "read-only system runtime, isolated home and temporary files, one workspace mount",
};

function inside(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative !== ".." && !relative.startsWith("../") && !path.isAbsolute(relative);
}

function decodeMountPath(value: string): string {
  return value.replace(/\\([0-7]{3})/g, (_, octal) => String.fromCharCode(parseInt(octal, 8)));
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

interface LinuxSandboxOptions {
  workspace: string;
  cwd: string;
  mode: Exclude<SandboxMode, "off">;
  network: SandboxNetwork;
  signal?: AbortSignal;
  denied: (absolute: string, relative: string) => boolean;
}

export async function dedicatedWorkspace(directory: string): Promise<string> {
  const workspace = await fs.realpath(directory);
  const userHome = await fs.realpath(homedir());
  if (workspace.split("/").filter(Boolean).length < 2 || inside(workspace, userHome) ||
      ["/usr", "/etc", "/proc", "/sys", "/dev", "/run", "/bin", "/lib", "/lib64"].some((root) => inside(root, workspace))) {
    throw new Error("Choose a dedicated project directory outside system paths and the account home root.");
  }
  return workspace;
}

export async function linuxSandboxArgs(options: LinuxSandboxOptions): Promise<string[]> {
  if (process.platform !== "linux" || process.arch !== "x64") {
    throw new Error("Linux amd64 is required for the Bubblewrap sandbox.");
  }
  const workspace = await dedicatedWorkspace(options.workspace);
  const cwd = await fs.realpath(options.cwd);
  if (!inside(workspace, cwd) || options.denied(workspace, ".")) throw new Error("The project or command working directory is protected.");
  const mounts = (await fs.readFile("/proc/self/mountinfo", "utf8")).split("\n");
  if (mounts.some((line) => {
    const target = decodeMountPath(line.split(" ")[4] ?? "");
    return path.isAbsolute(target) && target !== workspace && inside(workspace, target);
  })) throw new Error("The project contains a nested mount. Choose a workspace without nested mounts.");

  const args = [
    "--unshare-user", "--disable-userns", "--unshare-pid", "--unshare-ipc", "--unshare-uts", "--unshare-cgroup",
    ...(options.network !== "host" ? ["--unshare-net"] : []),
    "--new-session", "--die-with-parent", "--cap-drop", "ALL", "--seccomp", "3",
    "--clearenv", "--setenv", "PATH", "/usr/bin:/bin", "--setenv", "LANG", "C.UTF-8",
    "--setenv", "HOME", "/tmp/penguin-home", "--setenv", "TMPDIR", "/tmp",
    "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp", "--dir", "/tmp/penguin-home",
    "--ro-bind", "/usr", "/usr",
  ];
  for (const directory of ["/bin", "/sbin", "/lib", "/lib64"]) {
    const info = await fs.lstat(directory).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (info?.isSymbolicLink()) args.push("--symlink", await fs.readlink(directory), directory);
    else if (info?.isDirectory()) args.push("--ro-bind", directory, directory);
  }
  for (const directory of ["/usr/local", "/usr/lib/wsl"]) {
    if (await fs.stat(directory).then((stat) => stat.isDirectory(), () => false)) {
      args.push("--tmpfs", directory, "--remount-ro", directory);
    }
  }
  if (options.network === "host") {
    for (const location of ["/etc/resolv.conf", "/etc/hosts", "/etc/ssl/certs"]) {
      args.push("--ro-bind-try", location, location);
    }
  }
  args.push(options.mode === "workspace-write" ? "--bind" : "--ro-bind", workspace, VISIBLE_WORKSPACE);

  let entries = 0;
  let masks = 0;
  const hardlinks = new Map<string, { links: number; paths: string[] }>();
  function mask(relative: string, directory: boolean) {
    if (++masks > MAX_MASKS) throw new Error("Workspace exceeds the sandbox mount limit.");
    if (inside(path.join(workspace, relative), cwd)) throw new Error("The command working directory is protected.");
    const mount = path.join(VISIBLE_WORKSPACE, relative);
    if (directory) args.push("--tmpfs", mount, "--remount-ro", mount);
    else args.push("--ro-bind", "/dev/null", mount);
  }
  async function maskProtected(directory: string): Promise<void> {
    for (const entry of await fs.readdir(path.join(workspace, directory), { withFileTypes: true })) {
      options.signal?.throwIfAborted();
      if (++entries > MAX_ENTRIES) throw new Error("Workspace exceeds the sandbox inspection limit.");
      const relative = path.join(directory, entry.name);
      const denied = options.denied(path.join(workspace, relative), relative);
      if (entry.isSymbolicLink()) {
        // Never resolve attacker-controlled mount destinations through symlinks.
        if (denied) throw new Error(`Protected workspace path is a symlink: ${relative}`);
        continue;
      }
      if (denied || !entry.isDirectory() && !entry.isFile()) mask(relative, entry.isDirectory());
      else if (entry.isDirectory()) await maskProtected(relative);
      else {
        const info = await fs.lstat(path.join(workspace, relative), { bigint: true });
        if (!info.isFile()) throw new Error("Workspace changed during sandbox inspection.");
        if (info.nlink > 1n) {
          const key = `${info.dev}:${info.ino}`;
          const group = hardlinks.get(key) ?? { links: Number(info.nlink), paths: [] };
          group.paths.push(relative);
          hardlinks.set(key, group);
        }
      }
    }
  }
  await maskProtected("");
  for (const { links, paths } of hardlinks.values()) {
    if (links !== paths.length) for (const relative of paths) mask(relative, false);
  }
  args.push("--remount-ro", "/", "--chdir", path.join(VISIBLE_WORKSPACE, path.relative(workspace, cwd)), "--");
  return args;
}

export type ToolChild = ChildProcessByStdio<Writable | null, Readable, Readable>;

export async function spawnIsolated(
  command: string, argv: string[], options: LinuxSandboxOptions, stdin: "ignore" | "pipe",
): Promise<ToolChild> {
  const args = await linuxSandboxArgs(options);
  options.signal?.throwIfAborted();
  const child = spawn(BWRAP, [...args, command, ...argv], {
    stdio: [stdin, "pipe", "pipe", "pipe"],
    env: { PATH: "/usr/bin:/bin", LANG: "C.UTF-8" },
    detached: true,
  }) as ToolChild;
  const filter = child.stdio[3] as Writable;
  // The launcher cannot run the target until it successfully loads the filter.
  filter.on("error", () => {});
  filter.end(seccompFilter());
  await once(child, "spawn");
  return child;
}
