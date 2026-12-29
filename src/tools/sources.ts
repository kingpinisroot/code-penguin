import path from "node:path";
import fs from "node:fs/promises";
import type { ToolSpec } from "./types.js";
import { TOOL_REGISTRY } from "./types.js";
import type { AgentSource } from "../sources.js";
import { realPath } from "../sandbox/path-bytes.js";
import { assertTextPath, readTextEntries } from "./fsutil.js";
import { readBoundedFile } from "../util/fsx.js";
import { isInside } from "../util/pathContainment.js";

const IGNORED = new Set([".git", "node_modules", "dist", ".penguin", ".aws"]);
const MAX_SOURCE_OUTPUT = 200_000;

export const sourceListSpec: ToolSpec = {
  name: "sourceList",
  description: "List files in a read-only project source or conversation attachment.",
  inputSchema: {
    type: "object",
    properties: {
      sourceId: { type: "string", description: "ID returned with the attached sources." },
      path: { type: "string", description: "Folder inside the source (default '.')." },
      maxEntries: { type: "integer", minimum: 1, maximum: 500 },
    },
    required: ["sourceId"],
    additionalProperties: false,
  },
};

export const sourceReadSpec: ToolSpec = {
  name: "sourceRead",
  description: "Read a text file from a read-only project source or conversation attachment.",
  inputSchema: {
    type: "object",
    properties: {
      sourceId: { type: "string", description: "ID returned with the attached sources." },
      path: { type: "string", description: "File inside the source; omit for a single-file source." },
    },
    required: ["sourceId"],
    additionalProperties: false,
  },
};

export interface SourceListArgs { sourceId: string; path?: string; maxEntries?: number }
export interface SourceReadArgs { sourceId: string; path?: string }

function sourceById(sourceId: string, sources: AgentSource[] | undefined): AgentSource {
  if (typeof sourceId !== "string") throw new Error("sourceId must be a string");
  const source = sources?.find((item) => item.id === sourceId);
  if (!source) throw new Error(`Unknown source: ${sourceId}`);
  assertTextPath(source.path, source.path);
  return source;
}

async function sourcePath(source: AgentSource, input = "."): Promise<string> {
  if (typeof input !== "string" || path.isAbsolute(input)) throw new Error("Source paths must be relative.");
  if (!input.isWellFormed()) throw new Error("Source paths must be valid UTF-8.");
  const root = path.resolve(source.path);
  if (source.kind === "file" && input !== "." && input !== "") throw new Error("A file source has no child paths.");
  const rootStat = await fs.lstat(root);
  if (rootStat.isSymbolicLink() || (source.kind === "file" ? !rootStat.isFile() : !rootStat.isDirectory())) {
    throw new Error(`Source is no longer available: ${source.name}`);
  }
  if (await realPath(root) !== root) throw new Error("Symlink paths are not available in sources.");
  const relative = source.kind === "file" && (input === "." || input === "")
    ? ""
    : input;
  const target = path.resolve(root, relative);
  if (!isInside(root, target)) throw new Error("Path outside source.");
  let current = source.kind === "file" ? path.dirname(root) : root;
  const parts = source.kind === "file" ? [path.basename(root)] : path.relative(root, target).split(path.sep).filter(Boolean);
  for (const part of parts) {
    current = path.join(current, part);
    const stat = await fs.lstat(current);
    if (stat.isSymbolicLink()) throw new Error(`Symlink paths are not available in sources: ${input}`);
  }
  return target;
}

export async function sourceList(args: SourceListArgs, sources: AgentSource[] = [], isPathDenied?: (path: string) => boolean) {
  const source = sourceById(args.sourceId, sources);
  if (isPathDenied?.(source.path)) throw new Error("This source is blocked by the project deny rules.");
  if (source.kind === "file") return { sourceId: source.id, entries: [source.name], truncated: false };
  const target = await sourcePath(source, args.path ?? ".");
  if (isPathDenied?.(target)) throw new Error("This source path is blocked by the project deny rules.");
  const cap = Math.max(1, Math.min(500, Math.floor(args.maxEntries ?? 200)));
  const entries: string[] = [];
  const walk = async (directory: string, prefix: string): Promise<boolean> => {
    const items = await readTextEntries(directory);
    items.sort((a, b) => a.name.localeCompare(b.name));
    for (const item of items) {
      if (entries.length >= cap) return true;
      const absolute = path.join(directory, item.name);
      const sensitiveFile = /^\.env(?:$|\.)/i.test(item.name) || [".netrc", ".npmrc", ".pypirc"].includes(item.name);
      if (sensitiveFile || (item.isDirectory() && IGNORED.has(item.name)) || item.isSymbolicLink() || isPathDenied?.(absolute)) continue;
      const rel = prefix ? `${prefix}/${item.name}` : item.name;
      if (item.isDirectory()) {
        entries.push(`${rel}/`);
        if (await walk(path.join(directory, item.name), rel)) return true;
      } else if (item.isFile()) entries.push(rel);
    }
    return false;
  };
  const truncated = await walk(target, path.relative(source.path, target).split(path.sep).filter(Boolean).join("/"));
  return { sourceId: source.id, entries, truncated };
}

export async function sourceRead(args: SourceReadArgs, sources: AgentSource[] = [], isPathDenied?: (path: string) => boolean) {
  const source = sourceById(args.sourceId, sources);
  if (isPathDenied?.(source.path)) throw new Error("This source is blocked by the project deny rules.");
  const target = await sourcePath(source, args.path ?? ".");
  if (isPathDenied?.(target)) throw new Error("This source path is blocked by the project deny rules.");
  // Opened without following a final symlink and checked on the descriptor,
  // so swapping the file after validation cannot redirect or stall the read.
  const content = await readBoundedFile(target, { strictPath: true, maxBytes: 2 * 1024 * 1024 })
    .then((result) => result.data.toString("utf8"))
    .catch((error: NodeJS.ErrnoException & { code?: string }) => {
      if (error.code === "ENOENT") throw error;
      throw new Error("Source file must be a regular file smaller than 2 MiB.");
    });
  if (content.includes("\0")) throw new Error("Binary source files cannot be read as text.");
  return {
    sourceId: source.id,
    path: source.kind === "file" ? source.name : path.relative(source.path, target).split(path.sep).join("/"),
    content: content.slice(0, MAX_SOURCE_OUTPUT),
    truncated: content.length > MAX_SOURCE_OUTPUT,
  };
}

TOOL_REGISTRY.set(sourceListSpec.name, sourceListSpec);
TOOL_REGISTRY.set(sourceReadSpec.name, sourceReadSpec);
