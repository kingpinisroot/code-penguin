// Curated, project-scoped Markdown notes for durable agent memory.
import { MEMORY_DIRECTORY } from "../memory/index.js";
import { MemoryFileManager } from "../memory/filesystem.js";
import type { ToolContext, ToolSpec } from "./types.js";
import { TOOL_REGISTRY } from "./types.js";

const memoryManager = (ctx: ToolContext) => new MemoryFileManager(ctx.memoryDirectory ?? MEMORY_DIRECTORY);
const notePath = (ctx: ToolContext, name?: string) => memoryManager(ctx).getBrainPath(name);

export const memorySearchSpec: ToolSpec = {
  name: "memorySearch",
  description: "Search curated project memory in .penguin/memory/*.md. Use an empty query to list notes.",
  inputSchema: {
    type: "object",
    properties: { query: { type: "string", description: "Project topic or keywords; empty lists available notes." } },
    required: ["query"],
    additionalProperties: false,
  },
};

export const memoryReadSpec: ToolSpec = {
  name: "memoryRead",
  description: "Read one Markdown project memory note by its filename, such as architecture.md.",
  inputSchema: {
    type: "object",
    properties: { name: { type: "string", description: "Markdown filename returned by memorySearch." } },
    required: ["name"],
    additionalProperties: false,
  },
};

export const memoryWriteSpec: ToolSpec = {
  name: "memoryWrite",
  description: "Create or update a curated Markdown project memory note. Save durable project facts or decisions, not conversation transcripts.",
  inputSchema: {
    type: "object",
    properties: {
      name: { type: "string", description: "Lowercase topic filename ending in .md, such as architecture.md." },
      content: { type: "string", description: "Complete Markdown contents for the note." },
    },
    required: ["name", "content"],
    additionalProperties: false,
  },
};

export async function memorySearch(args: unknown, ctx: ToolContext) {
  const query = (args as { query?: unknown })?.query;
  if (typeof query !== "string" || query.length > 500) throw new Error("memorySearch requires a query up to 500 characters");
  return (await memoryManager(ctx).searchBrainFiles(ctx.workspace, query)).map((item) => ({
    path: notePath(ctx, item.name),
    matches: item.matches,
  }));
}

export async function memoryRead(args: unknown, ctx: ToolContext) {
  const name = (args as { name?: unknown })?.name;
  if (typeof name !== "string") throw new Error("memoryRead requires a note name");
  return { path: notePath(ctx, name), content: await memoryManager(ctx).readBrainFile(ctx.workspace, name) };
}

export async function memoryWrite(args: unknown, ctx: ToolContext) {
  if (ctx.readOnly) throw new Error("memoryWrite: denied by read-only context");
  const value = args as { name?: unknown; content?: unknown };
  if (typeof value?.name !== "string" || typeof value.content !== "string") {
    throw new Error("memoryWrite requires a note name and Markdown content");
  }
  await memoryManager(ctx).writeBrainFile(ctx.workspace, value.content, value.name);
  return { path: notePath(ctx, value.name), bytes: Buffer.byteLength(value.content, "utf8") };
}

for (const spec of [memorySearchSpec, memoryReadSpec, memoryWriteSpec]) TOOL_REGISTRY.set(spec.name, spec);
