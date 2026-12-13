// PENGUIN: usage attribution by capability (runtime, skill, plugin, MCP server,
// subagent, rule, built-in tool).
// Providers bill whole requests, so per-capability token counts are
// *estimates of the context each capability contributed*: tool schemas sent
// with each request, instructions injected into the prompt, and tool results
// fed back to the model (characters / 4). They are labeled as such and are
// never mixed with provider-reported totals.

export type CapabilityKind = "runtime" | "skill" | "plugin" | "mcp" | "subagent" | "rule" | "builtin";

export interface AttributionEntry {
  /** "<kind>:<id>", for example "mcp:github" or "skill:review". */
  key: string;
  kind: CapabilityKind;
  id: string;
  calls: number;
  errors: number;
  durationMs: number;
  /** Estimated tokens of tool schemas advertised across requests. */
  schemaTokens: number;
  /** Estimated tokens of instructions injected into the system prompt across requests. */
  instructionTokens: number;
  /** Estimated tokens of tool results returned to the model. */
  resultTokens: number;
  /** Plugin that contributed this capability, when known. */
  pluginId?: string;
}

export interface RunAttribution {
  version: 1;
  basis: "estimated-context";
  runtime: string;
  requests: number;
  entries: AttributionEntry[];
}

const ID = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/;
const tokens = (chars: number) => Math.ceil(Math.max(0, chars) / 4);

export function capabilityKey(kind: CapabilityKind, id: string): string {
  return `${kind}:${ID.test(id) ? id : "unknown"}`;
}

/** Map a tool call to the capability that served it. */
export function toolCapability(
  tool: string,
  source: "builtin" | "mcp" | "subagent",
  args: Record<string, unknown>,
  server?: string,
): { kind: CapabilityKind; id: string } {
  if (source === "mcp") {
    const parsed = server ?? tool.match(/^mcp__(.+?)__/)?.[1];
    return { kind: "mcp", id: parsed && ID.test(parsed) ? parsed : "unknown" };
  }
  if (source === "subagent") return { kind: "subagent", id: typeof args.agent === "string" && ID.test(args.agent) ? args.agent : "unknown" };
  if (tool === "loadSkill" && typeof args.id === "string" && ID.test(args.id)) return { kind: "skill", id: args.id };
  if (tool === "loadRule" && typeof args.id === "string" && ID.test(args.id)) return { kind: "rule", id: args.id };
  return { kind: "builtin", id: ID.test(tool) ? tool : "unknown" };
}

export class UsageAttributor {
  private readonly entries = new Map<string, AttributionEntry>();
  private requests = 0;

  /** `origins` maps capability keys ("skill:x", "mcp:y", "subagent:z") to the contributing plugin ID. */
  constructor(private readonly runtime: string, private readonly origins: Readonly<Record<string, string>> = {}) {
    this.entry("runtime", runtime);
  }

  private entry(kind: CapabilityKind, id: string): AttributionEntry {
    const key = capabilityKey(kind, id);
    let entry = this.entries.get(key);
    if (!entry) {
      const pluginId = this.origins[key];
      entry = { key, kind, id: key.slice(kind.length + 1), calls: 0, errors: 0, durationMs: 0, schemaTokens: 0, instructionTokens: 0, resultTokens: 0,
        ...(pluginId && ID.test(pluginId) ? { pluginId } : {}) };
      this.entries.set(key, entry);
    }
    return entry;
  }

  /** Record one model request: the tool schemas and injected instructions it carried. */
  recordRequest(
    tools: ReadonlyArray<{ kind: CapabilityKind; id: string; schemaChars: number }>,
    instructions: ReadonlyArray<{ kind: CapabilityKind; id: string; chars: number }>,
  ): void {
    this.requests++;
    this.entry("runtime", this.runtime).calls++;
    for (const tool of tools) this.entry(tool.kind, tool.id).schemaTokens += tokens(tool.schemaChars);
    for (const item of instructions) this.entry(item.kind, item.id).instructionTokens += tokens(item.chars);
  }

  recordToolCall(kind: CapabilityKind, id: string, outcome: { resultChars: number; durationMs: number; error?: boolean }): void {
    const entry = this.entry(kind, id);
    entry.calls++;
    entry.durationMs += Math.max(0, Math.round(outcome.durationMs));
    entry.resultTokens += tokens(outcome.resultChars);
    if (outcome.error) entry.errors++;
  }

  snapshot(): RunAttribution {
    const entries = [...this.entries.values()].map((entry) => ({ ...entry }));
    // Roll capability usage up into plugin entries so plugins can be compared directly.
    const plugins = new Map<string, AttributionEntry>();
    for (const entry of entries) {
      if (!entry.pluginId) continue;
      const key = capabilityKey("plugin", entry.pluginId);
      const plugin = plugins.get(key) ?? { key, kind: "plugin" as const, id: entry.pluginId, calls: 0, errors: 0, durationMs: 0,
        schemaTokens: 0, instructionTokens: 0, resultTokens: 0 };
      for (const field of ["calls", "errors", "durationMs", "schemaTokens", "instructionTokens", "resultTokens"] as const) plugin[field] += entry[field];
      plugins.set(key, plugin);
    }
    const all = [...entries, ...plugins.values()].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    return { version: 1, basis: "estimated-context", runtime: this.runtime, requests: this.requests, entries: all };
  }
}

/** Merge attributions from several runs (for session-level breakdowns). */
export function mergeAttributions(items: ReadonlyArray<RunAttribution | undefined>): AttributionEntry[] {
  const merged = new Map<string, AttributionEntry>();
  for (const item of items) {
    if (!item || item.version !== 1 || !Array.isArray(item.entries)) continue;
    for (const entry of item.entries) {
      if (!entry || typeof entry.key !== "string") continue;
      const target = merged.get(entry.key) ?? { ...entry, calls: 0, errors: 0, durationMs: 0, schemaTokens: 0, instructionTokens: 0, resultTokens: 0 };
      for (const field of ["calls", "errors", "durationMs", "schemaTokens", "instructionTokens", "resultTokens"] as const) {
        const value = entry[field];
        if (typeof value === "number" && Number.isFinite(value) && value >= 0) target[field] += value;
      }
      merged.set(entry.key, target);
    }
  }
  return [...merged.values()].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}
