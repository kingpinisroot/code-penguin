/**
 * One status vocabulary for MCP servers, skills, hooks and plugins.
 *
 * Every status is derived from the capability inventory
 * (`resolveCapabilities` in src/runtime/capabilities.ts) and, for MCP
 * servers, from the stored credential state the bootstrap already reports.
 * Nothing here decides whether a capability runs; it only names the result.
 */
import type { ResolvedCapability } from "../runtime/capabilities.js";

export const INTEGRATION_STATUSES = [
  "active", "off", "opt-in", "needs-trust", "permission-required", "unavailable", "needs-setup", "vendor-managed",
] as const;
export type IntegrationStatus = typeof INTEGRATION_STATUSES[number];

export const INTEGRATION_KINDS = ["mcp", "skills", "hooks", "plugins"] as const;
export type IntegrationKind = typeof INTEGRATION_KINDS[number];

/** Chip text for each status. */
export const STATUS_LABELS: Readonly<Record<IntegrationStatus, string>> = Object.freeze({
  "active": "Active",
  "off": "Off",
  "opt-in": "Opt-in required",
  "needs-trust": "Needs project trust",
  "permission-required": "Permission required",
  "unavailable": "Unavailable",
  "needs-setup": "Needs setup",
  "vendor-managed": "Managed by runtime",
});

/** Why an entry has its status: the inventory's reasons plus MCP credential setup. */
export type IntegrationReason = NonNullable<ResolvedCapability["reason"]> |
  "oauth-disconnected" | "oauth-expired" | "credential-store-unavailable" | "credentials-missing";

/** The central reasonLabels source for status chips and tooltips. */
export const REASON_LABELS: Readonly<Record<IntegrationReason, string>> = Object.freeze({
  "user": "Turned off for this project",
  "disabled": "Disabled in its configuration",
  "opt-in": "Enable it for this project to use it",
  "untrusted": "Trust this project folder to use it",
  "missing-permission": "Grant the plugin's requested permissions",
  "incompatible": "Not compatible with this version of Code Penguin",
  "conflict": "Conflicts with another integration of the same ID",
  "dependency": "Depends on a plugin or skill that is not active",
  "runtime": "Not supported by this runtime",
  "vendor": "The runtime manages its own integrations",
  "oauth-disconnected": "Sign in with OAuth to connect",
  "oauth-expired": "The OAuth sign-in expired; sign in again",
  "credential-store-unavailable": "The credential store is unavailable",
  "credentials-missing": "Add the server's credentials",
});

const REASON_STATUS: Readonly<Record<NonNullable<ResolvedCapability["reason"]>, IntegrationStatus>> = Object.freeze({
  "user": "off",
  "disabled": "off",
  "opt-in": "opt-in",
  "untrusted": "needs-trust",
  "missing-permission": "permission-required",
  "incompatible": "unavailable",
  "conflict": "unavailable",
  "dependency": "unavailable",
  "runtime": "unavailable",
  "vendor": "vendor-managed",
});

export interface IntegrationStatusResult { status: IntegrationStatus; reason?: IntegrationReason }

/**
 * Status of one resolved capability. `setup` is an MCP credential problem
 * that turns an otherwise active server into `needs-setup`.
 */
export function integrationStatus(entry: Pick<ResolvedCapability, "state" | "reason">,
  setup?: IntegrationReason): IntegrationStatusResult {
  if (entry.state === "vendor-managed") return { status: "vendor-managed", reason: "vendor" };
  if (entry.state === "unsupported") return { status: "unavailable", reason: "runtime" };
  if (entry.state === "active") return setup ? { status: "needs-setup", reason: setup } : { status: "active" };
  const reason = entry.reason;
  return reason ? { status: REASON_STATUS[reason] ?? "unavailable", reason } : { status: "off" };
}

export interface IntegrationItem {
  /** Capability ID (`mcp:<name>`, `skill:<id>`, `plugin:<id>`, `hook:<hash>`). */
  id: string;
  name: string;
  /** Status in `runtime` (the default runtime). */
  status: IntegrationStatus;
  reason?: IntegrationReason;
  reasonLabel?: string;
  runtime: string;
  toggleable: boolean;
  /** Status per runtime ID. */
  runtimes: Record<string, IntegrationStatusResult>;
}

export type StatusCounts = Record<IntegrationStatus, number>;

export interface IntegrationGroup {
  items: IntegrationItem[];
  /** Entries in this group, including any not listed because of the item limit. */
  total: number;
  truncated: boolean;
  /** Counts in the default runtime. */
  counts: StatusCounts;
  byRuntime: Record<string, StatusCounts>;
}

export interface IntegrationsModel {
  defaultRuntime: string;
  statuses: readonly IntegrationStatus[];
  statusLabels: Readonly<Record<IntegrationStatus, string>>;
  reasonLabels: Readonly<Record<IntegrationReason, string>>;
  mcp: IntegrationGroup;
  skills: IntegrationGroup;
  hooks: IntegrationGroup;
  plugins: IntegrationGroup;
}

const KIND_OF: Readonly<Record<ResolvedCapability["type"], IntegrationKind>> = Object.freeze({
  mcp: "mcp", skill: "skills", hook: "hooks", plugin: "plugins",
});

export const INTEGRATION_ITEM_LIMIT = 200;

const emptyCounts = (): StatusCounts =>
  Object.fromEntries(INTEGRATION_STATUSES.map((status) => [status, 0])) as StatusCounts;

/**
 * Build the integrations model from each runtime's resolved inventory.
 * `mcpSetup` maps an MCP server name to its credential setup problem, if any.
 */
export function integrationsModel(defaultRuntime: string,
  resolvedByRuntime: ReadonlyArray<{ runtime: string; entries: readonly ResolvedCapability[] }>,
  mcpSetup: ReadonlyMap<string, IntegrationReason> = new Map(), limit = INTEGRATION_ITEM_LIMIT): IntegrationsModel {
  const groups = Object.fromEntries(INTEGRATION_KINDS.map((kind) => [kind, {
    items: [] as IntegrationItem[], total: 0, truncated: false, counts: emptyCounts(), byRuntime: {} as Record<string, StatusCounts>,
  }])) as Record<IntegrationKind, IntegrationGroup>;
  const items = new Map<string, IntegrationItem>();
  const primary = resolvedByRuntime.find((item) => item.runtime === defaultRuntime) ?? resolvedByRuntime[0];
  for (const kind of INTEGRATION_KINDS) for (const { runtime } of resolvedByRuntime) groups[kind].byRuntime[runtime] = emptyCounts();
  // The default runtime first, so the other runtimes add to its items.
  const ordered = primary ? [primary, ...resolvedByRuntime.filter((item) => item !== primary)] : [];
  for (const { runtime, entries } of ordered) {
    for (const entry of entries) {
      const kind = KIND_OF[entry.type];
      if (!kind) continue;
      const result = integrationStatus(entry, entry.type === "mcp" ? mcpSetup.get(entry.name) : undefined);
      groups[kind].byRuntime[runtime][result.status]++;
      if (runtime !== primary?.runtime) {
        const item = items.get(entry.id);
        if (item) item.runtimes[runtime] = result;
        continue;
      }
      groups[kind].counts[result.status]++;
      groups[kind].total++;
      const item: IntegrationItem = {
        id: entry.id, name: entry.displayName ?? entry.name, status: result.status,
        ...(result.reason ? { reason: result.reason, reasonLabel: REASON_LABELS[result.reason] } : {}),
        runtime, toggleable: entry.toggleable, runtimes: { [runtime]: result },
      };
      items.set(entry.id, item);
      if (groups[kind].items.length < limit) groups[kind].items.push(item);
      else groups[kind].truncated = true;
    }
  }
  return {
    defaultRuntime: primary?.runtime ?? defaultRuntime, statuses: INTEGRATION_STATUSES,
    statusLabels: STATUS_LABELS, reasonLabels: REASON_LABELS, ...groups,
  };
}
