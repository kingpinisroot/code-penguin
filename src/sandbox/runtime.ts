import { constants } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { RuntimeLink, RuntimeMount, SandboxPolicy } from "./contract.js";
import { SandboxFailure } from "./contract.js";
import { mountsPluginRoot } from "./linux.js";
import { nativeFs as fs } from "./native-fs.js";
import { fsPath, listNames, pathText, realPath } from "./path-bytes.js";
import { isInside as inside } from "../util/pathContainment.js";

const MAX_PACKAGE_DEPENDENCIES = 256;
const SYSTEM_ROOTS = ["/usr", "/bin", "/sbin", "/lib", "/lib64", "/workspace"];

export interface RuntimeVisibility {
  mounts: RuntimeMount[];
  links: RuntimeLink[];
  pathDirs: string[];
  command?: string;
}

function visibleSystemPath(value: string): boolean {
  return SYSTEM_ROOTS.some((root) => inside(root, value)) && !inside("/usr/local", value);
}

function denied(policy: SandboxPolicy, value: string): void {
  if (policy.isPathDenied(value)) throw new SandboxFailure("policy-denied", `Sandbox runtime path is protected: ${value}`);
}

async function findExecutable(command: string, env: NodeJS.ProcessEnv, cwd: string): Promise<string> {
  if (command.includes(path.sep)) {
    const candidate = path.resolve(cwd, command);
    try { await fs.access(fsPath(candidate), constants.X_OK); return candidate; }
    catch { throw new SandboxFailure("runtime-unavailable", `Configured executable is unavailable: ${candidate}`); }
  }
  for (const directory of (env.PATH ?? process.env.PATH ?? "").split(path.delimiter).filter(Boolean)) {
    const candidate = path.resolve(directory, command);
    try { await fs.access(fsPath(candidate), constants.X_OK); return candidate; } catch { /* Continue through PATH. */ }
  }
  throw new SandboxFailure("runtime-unavailable", `Configured executable was not found on PATH: ${command}`);
}

function splitWords(value: string): string[] {
  const words: string[] = [];
  let word = "";
  let quote = "";
  let escaped = false;
  for (const char of value) {
    if (escaped) { word += char; escaped = false; }
    else if (char === "\\" && quote !== "'") escaped = true;
    else if (quote) { if (char === quote) quote = ""; else word += char; }
    else if (char === "'" || char === '"') quote = char;
    else if (/\s/.test(char)) { if (word) { words.push(word); word = ""; } }
    else word += char;
  }
  if (escaped || quote) throw new SandboxFailure("runtime-unavailable", "Executable has an invalid shebang.");
  if (word) words.push(word);
  return words;
}

function envInterpreter(words: string[]): string | undefined {
  let index = 0;
  while (index < words.length) {
    const word = words[index]!;
    if (word === "-S") return splitWords(words.slice(index + 1).join(" "))[0];
    if (word === "--") return words[index + 1];
    if (word === "-i" || word === "--ignore-environment") { index++; continue; }
    if (word === "-u" || word === "--unset") { index += 2; continue; }
    if (word.startsWith("--unset=") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) { index++; continue; }
    if (word.startsWith("-")) { index++; continue; }
    return word;
  }
  return undefined;
}

async function shebang(file: string): Promise<string[] | undefined> {
  const handle = await fs.open(fsPath(file), constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const buffer = Buffer.alloc(4096);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const data = buffer.subarray(0, bytesRead);
    if (data.toString("latin1", 0, 2) !== "#!") return undefined;
    const newline = data.indexOf("\n");
    return splitWords(pathText(data.subarray(2, newline < 0 ? undefined : newline)).trim());
  } finally { await handle.close(); }
}

async function elfInterpreter(file: string): Promise<string | undefined> {
  const handle = await fs.open(fsPath(file), constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const header = Buffer.alloc(64);
    const { bytesRead } = await handle.read(header, 0, header.length, 0);
    if (bytesRead < 20 || header.toString("binary", 0, 4) !== "\x7fELF") return undefined;
    if (header[4] !== 2 || header[5] !== 1) {
      throw new SandboxFailure("runtime-unavailable", `Unsupported executable format for ${file}; expected 64-bit little-endian ELF.`);
    }
    const offset = Number(header.readBigUInt64LE(32));
    const entrySize = header.readUInt16LE(54);
    const count = header.readUInt16LE(56);
    if (entrySize < 56 || count > 4096 || offset + entrySize * count > Number.MAX_SAFE_INTEGER) {
      throw new SandboxFailure("runtime-unavailable", `Invalid ELF program headers in ${file}.`);
    }
    const table = Buffer.alloc(entrySize * count);
    await handle.read(table, 0, table.length, offset);
    for (let index = 0; index < count; index++) {
      const start = index * entrySize;
      if (table.readUInt32LE(start) !== 3) continue;
      const fileOffset = Number(table.readBigUInt64LE(start + 8));
      const size = Number(table.readBigUInt64LE(start + 32));
      if (!size || size > 4096) throw new SandboxFailure("runtime-unavailable", `Invalid ELF interpreter in ${file}.`);
      const contents = Buffer.alloc(size);
      await handle.read(contents, 0, size, fileOffset);
      return pathText(contents).replace(/\0.*$/, "");
    }
    return undefined;
  } finally { await handle.close(); }
}

async function packageRoot(file: string): Promise<string | undefined> {
  let current = path.dirname(file);
  for (;;) {
    try {
      const info = await fs.stat(fsPath(path.join(current, "package.json")));
      if (info.isFile()) return await realPath(current);
    } catch { /* Keep walking until the filesystem root. */ }
    const parent = path.dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

async function inspectRuntimeTree(root: string, policy: SandboxPolicy): Promise<void> {
  const pending = [root];
  let visited = 0;
  // Batch lookups so libuv's small thread pool stays busy; the limits and
  // deny checks are applied to every entry exactly as in a serial walk.
  const STAT_BATCH = 128;
  while (pending.length) {
    const batch = pending.splice(-STAT_BATCH);
    for (const current of batch) {
      denied(policy, current);
      if (++visited > 100_000) throw new SandboxFailure("runtime-unavailable", `Runtime package is too large to inspect: ${root}`);
    }
    const infos = await Promise.all(batch.map((current) => fs.lstat(fsPath(current))));
    const directories: string[] = [];
    for (const [index, current] of batch.entries()) {
      const info = infos[index]!;
      if (info.isSymbolicLink()) {
        const target = await realPath(current).catch(() => current);
        denied(policy, target);
      } else if (info.isDirectory()) directories.push(current);
    }
    const listings = await Promise.all(directories.map((directory) => listNames(directory)));
    for (const [index, entries] of listings.entries()) {
      for (const entry of entries) pending.push(path.join(directories[index]!, entry));
    }
  }
}

export async function resolveRuntimeVisibility(
  configuredExecutables: readonly string[],
  policy: SandboxPolicy,
  env: NodeJS.ProcessEnv,
  cwd: string,
  command?: string,
  args: readonly string[] = [],
): Promise<RuntimeVisibility> {
  const mounts = new Map<string, RuntimeMount>();
  const links = new Map<string, RuntimeLink>();
  const pathDirs = new Set<string>();
  const mountedDirectories: string[] = [];
  const visitedExecutables = new Set<string>();
  const visitedPackages = new Set<string>();
  let dependencyCount = 0;
  const workspace = await realPath(policy.workspaceRoot).catch(() => policy.workspaceRoot);
  const pluginRoots = (policy.pluginReadRoots ?? []).filter((root) => mountsPluginRoot(root, workspace));
  const pluginRootOf = (file: string) => pluginRoots.find((root) => inside(root, file));

  const addMount = async (source: string, destination: string, directory: boolean): Promise<void> => {
    const resolved = await realPath(source);
    denied(policy, resolved);
    denied(policy, destination);
    if (visibleSystemPath(resolved) && visibleSystemPath(destination)) return;
    if (inside(policy.workspaceRoot, resolved) && inside(policy.workspaceRoot, destination)) return;
    if (mountedDirectories.some((root) => inside(root, destination))) return;
    // The plugin mount already shows this path. A second mount would fail on the
    // read-only root, or put masked files back.
    const pluginRoot = pluginRootOf(destination);
    if (pluginRoot && inside(pluginRoot, resolved)) return;
    const info = await fs.stat(fsPath(resolved), { bigint: true });
    const mount: RuntimeMount = {
      source: resolved, destination, dev: info.dev.toString(), ino: info.ino.toString(), directory,
    };
    mounts.set(destination, mount);
    if (directory) mountedDirectories.push(destination);
  };

  /** The package around `file`. A plugin's files never pull in a package that contains the plugin. */
  const ownPackage = async (file: string): Promise<string | undefined> => {
    const root = await packageRoot(file);
    const pluginRoot = pluginRootOf(file);
    return root && pluginRoot && !inside(pluginRoot, root) ? undefined : root;
  };

  const addPackage = async (root: string): Promise<void> => {
    const resolved = await realPath(root);
    if (visitedPackages.has(resolved)) return;
    if (++dependencyCount > MAX_PACKAGE_DEPENDENCIES) {
      // shortcut: cap transitive package mounts at 256, raise after stress-testing larger MCP dependency graphs.
      throw new SandboxFailure("runtime-unavailable", `Runtime dependency graph exceeds ${MAX_PACKAGE_DEPENDENCIES} packages.`);
    }
    visitedPackages.add(resolved);
    await inspectRuntimeTree(resolved, policy);
    await addMount(resolved, resolved, true);
    let metadata: Record<string, unknown>;
    try { metadata = JSON.parse(pathText(await fs.readFile(fsPath(path.join(resolved, "package.json"))))) as Record<string, unknown>; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw new SandboxFailure("runtime-unavailable", `Cannot inspect runtime package ${resolved}: ${error instanceof Error ? error.message : String(error)}`);
    }
    const dependencies = [metadata.dependencies, metadata.optionalDependencies, metadata.peerDependencies]
      .filter((record): record is Record<string, unknown> => !!record && typeof record === "object" && !Array.isArray(record));
    const optionalPeers = metadata.peerDependenciesMeta && typeof metadata.peerDependenciesMeta === "object"
      ? metadata.peerDependenciesMeta as Record<string, { optional?: boolean }> : {};
    const names = new Set(dependencies.flatMap((record) => Object.keys(record)));
    for (const name of names) {
      const candidatePaths: string[] = [];
      let directory = resolved;
      for (;;) {
        candidatePaths.push(path.join(directory, "node_modules", name));
        const parent = path.dirname(directory);
        if (parent === directory) break;
        directory = parent;
      }
      let candidate: string | undefined;
      for (const possible of candidatePaths) {
        try { await fs.access(fsPath(possible)); candidate = possible; break; } catch { /* Try the next Node lookup path. */ }
      }
      const optional = Object.hasOwn(metadata.optionalDependencies as object ?? {}, name) || optionalPeers[name]?.optional;
      if (!candidate) {
        if (optional) continue;
        throw new SandboxFailure("runtime-unavailable", `Runtime package ${path.basename(resolved)} requires missing dependency "${name}".`);
      }
      const dependencyRoot = await realPath(candidate).catch((error) => {
        throw new SandboxFailure("runtime-unavailable", `Cannot resolve runtime dependency "${name}": ${error instanceof Error ? error.message : String(error)}`);
      });
      denied(policy, candidate);
      await addMount(dependencyRoot, candidate, true);
      await addPackage(dependencyRoot);
    }
  };

  const addExecutable = async (input: string): Promise<string> => {
    const lexical = path.resolve(input);
    denied(policy, lexical);
    const real = await realPath(lexical).catch((error) => {
      throw new SandboxFailure("runtime-unavailable", `Cannot resolve sandbox executable ${lexical}: ${error instanceof Error ? error.message : String(error)}`);
    });
    denied(policy, real);
    const info = await fs.stat(fsPath(real));
    if (!info.isFile() || !(info.mode & 0o111)) throw new SandboxFailure("runtime-unavailable", `Sandbox executable is not an executable file: ${real}`);

    const script = await shebang(real);
    if (!visibleSystemPath(real) && !inside(policy.workspaceRoot, real)) {
      const root = await ownPackage(real);
      if (root) await addPackage(root);
      else await addMount(real, real, false);
      if (lexical !== real) links.set(lexical, { target: real, destination: lexical });
      pathDirs.add(path.dirname(lexical));
    }
    if (visitedExecutables.has(real)) return lexical;
    visitedExecutables.add(real);

    if (script?.length) {
      let interpreter = script[0]!;
      if (path.basename(interpreter) === "env") {
        const name = envInterpreter(script.slice(1));
        if (!name) throw new SandboxFailure("runtime-unavailable", `Cannot resolve the interpreter in ${real}.`);
        interpreter = await findExecutable(name, env, cwd);
      }
      const interpreterPath = await findExecutable(interpreter, env, cwd);
      await addExecutable(interpreterPath);
      if (/^(node|nodejs)$/.test(path.basename(interpreterPath))) {
        const root = await ownPackage(real);
        if (root) await addPackage(root);
        else await addMount(path.dirname(real), path.dirname(real), true);
      }
    } else {
      const loader = await elfInterpreter(real);
      if (loader && !visibleSystemPath(loader)) await addExecutable(loader);
    }
    return lexical;
  };

  for (const executable of configuredExecutables) {
    const pathName = executable.startsWith("~") ? path.join(homedir(), executable.slice(1).replace(/^[/\\]+/, "")) : path.resolve(executable);
    const resolved = await realPath(pathName).catch((error) => {
      throw new SandboxFailure("runtime-unavailable", `Configured sandbox runtime is unavailable (${pathName}): ${error instanceof Error ? error.message : String(error)}`);
    });
    if (inside(policy.workspaceRoot, resolved)) continue;
    await addExecutable(pathName);
  }

  let selectedCommand: string | undefined;
  if (command) {
    let defaultPath: string | undefined;
    if (!command.includes(path.sep)) {
      for (const directory of ["/usr/bin", "/bin", "/usr/local/bin"]) {
        const candidate = path.join(directory, command);
        try {
          const info = await fs.stat(fsPath(candidate));
          if (info.isFile() && (info.mode & 0o111)) { defaultPath = candidate; break; }
        } catch { /* Continue through the sandbox's standard command paths. */ }
      }
    }
    const executable = defaultPath ?? await findExecutable(command, env, cwd);
    selectedCommand = await addExecutable(executable);
    const nodeCommand = /^(node|nodejs)(\.exe)?$/.test(path.basename(executable));
    if (nodeCommand) {
      const script = args.find((argument) => /\.(?:[cm]?js)$/.test(argument) && !argument.startsWith("-"));
      if (script) {
        const scriptPath = path.resolve(cwd, script);
        try { await fs.access(fsPath(scriptPath)); await addExecutable(scriptPath); } catch { /* Node may receive a module name or inline code. */ }
      }
    }
  }

  return {
    mounts: [...mounts.values()].sort((a, b) => a.destination.length - b.destination.length),
    links: [...links.values()], pathDirs: [...pathDirs], command: selectedCommand,
  };
}
