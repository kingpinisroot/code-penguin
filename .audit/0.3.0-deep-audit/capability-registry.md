# Capability Registry

**Scope:** `src/runtime/capabilities.ts`, `src/desktop/server.ts` (`/api/capabilities`, bootstrap), `src/desktop/app.js` (runtime note), `src/plugins/`, `src/hooks/`, `src/mcp/`, `src/skills/`
**Verdict:** the capability inventory is real but it is an **inventory/discovery layer**, not an operational registry. No capability discovered in it can be activated by Codex or Antigravity through Penguin, and activation for Penguin is handled by the pre-existing configuration paths, not by this module.

---

## 1. What exists

`capabilityInventory(config, discovered, installed, sharedMcp)` (`src/runtime/capabilities.ts:21-60`) builds entries from:

| Source | Produced entries | Runtime assignment |
|---|---|---|
| `config.skills` | `skill:<id>` | `["penguin"]` |
| Discovered Codex skills (`skills/codex.ts`) | `skill:<id>` + `untrusted` status | `["penguin"]` |
| Installed Penguin plugins | `plugin:<id>` + version + permissions | `["penguin"]` if compatible |
| `config.mcpServers` | `mcp:<name>` + auth label | `["penguin"]`, or `["penguin","antigravity"]` when shared, HTTP and HTTPS |
| `config.hooks` | `hook:<hash>` | `["penguin"]` |

`matchCapabilities(entries, runtime)` (`capabilities.ts:62-64`) filters `status === "available"` and `supportedRuntimes.includes(runtime)`.

Consumers:
- `GET /api/capabilities?runtime=` (`server.ts:1015-1025`).
- Bootstrap `capabilities.activeCount` for Penguin (`server.ts:1051`).
- The renderer shows only the count in the runtime note (`app.js:270`). It never calls `/api/capabilities`.

## 2. Findings

### CAP-01 · High · The registry cannot activate or execute a capability
- **Affected component:** capability registry.
- **Location:** `src/runtime/capabilities.ts:62-64`; `src/desktop/server.ts:1015-1025`, `:1051`.
- **Root cause:** there is no `activate`, `deactivate`, `load`, `resolve`, or runtime-mount operation. `matchCapabilities` is only a filter for an HTTP response.
- **Evidence:** grep shows the only consumers are the API route and the bootstrap count. The run paths (`main()` and `runExternalChat`) never consult the inventory.
- **Consequences:** a skill shown as available for Penguin is available because the native config already loaded it, not because the registry activated it. For Codex and Antigravity the registry can never activate anything. The UI's "N enabled Penguin capabilities" count is the only user-visible effect.
- **Resolution:** add an activation adapter per runtime with a common interface (`canActivate(entry, runtime)`, `activate(entry, session)`, `deactivate`, `status`). Route run setup through it. Keep the inventory as the discovery input.
- **Dependencies:** URC-01, CAP-04.
- **Regression tests:** activate a skill/hook/MCP entry for each runtime and observe the effect in a runtime fixture; deactivation removes it; unsupported combinations return a typed reason.
- **Confidence:** Confirmed.

### CAP-02 · High · Runtime compatibility is hard-coded and unverified
- **Affected component:** capability registry.
- **Location:** `src/runtime/capabilities.ts:24`, `:36`, `:43-44`, `:51`.
- **Root cause:** skills/hooks/plugins are hard-coded to Penguin; MCP to Penguin (+ Antigravity if shared); Codex is never listed. No capability probe exists.
- **Evidence:** the literals above; `RuntimeId` includes codex and antigravity, but no entry ever lists codex.
- **Consequences:** the inventory cannot answer "which capabilities can this runtime actually use?" It reflects an assumption. Codex's own skills/MCP/hooks (which it does support natively) are invisible; Antigravity's native skills are invisible.
- **Resolution:** adapters should report capabilities by probing the runtime's advertised features (Codex `skills/list`, `mcpServerStatus/list`; ACP `configOptions`, MCP capability); vendor-owned capabilities should be listed as "vendor-managed" rather than unsupported.
- **Dependencies:** RUNT-02, CAP-04.
- **Regression tests:** per-runtime capability probe against fixtures; Codex MCP/skills appear as vendor-managed.
- **Confidence:** Confirmed.

### CAP-03 · Medium · The registry has no meaningful UI surface
- **Affected component:** desktop renderer.
- **Location:** `src/desktop/app.js:270`.
- **Root cause:** only `activeCount` is rendered. There is no list, filter, per-runtime view or detail panel.
- **Evidence:** no `/api/capabilities` call in `app.js`.
- **Consequences:** users cannot inspect what is available, why something is incompatible, or what is missing a permission. The endpoint is dead UI-wise.
- **Resolution:** a capability panel grouped by type and runtime, with status reasons and activation controls once CAP-01 exists.
- **Dependencies:** CAP-01.
- **Regression tests:** UI test listing entries, filtering by runtime, showing an untrusted/disabled reason.
- **Confidence:** Confirmed.

### CAP-04 · High · No lifecycle, persistence or dependency model
- **Affected component:** capability registry.
- **Location:** `src/runtime/capabilities.ts:7-18`.
- **Root cause:** `Capability` is a flat record (`status` string, no timestamps, owner, dependencies, conflict detail, enabled-per-runtime state). It is recomputed on every request.
- **Evidence:** the interface; no persistence layer anywhere.
- **Consequences:** capabilities cannot be enabled per runtime, versioned, upgraded, resolved against dependencies, or audited. Conflicts only replace an entry with `status: "conflict"`.
- **Resolution:** a persisted per-runtime capability state plus a resolver (dependencies, conflicts, versions) and lifecycle events. Keep credentials out of the registry.
- **Dependencies:** CAP-01.
- **Regression tests:** conflict between two skills with the same ID; dependency on a disabled plugin; per-runtime enable/disable persists across restart.
- **Confidence:** Confirmed.

### CAP-05 · Medium · Permission mapping is descriptive, not enforced
- **Affected component:** capability registry, permission model.
- **Location:** `src/runtime/capabilities.ts:15`, `:25`, `:38`, `:46`, `:52`.
- **Root cause:** `permissions` is a `string[]` of labels (`external-mcp`, `execute-shell`, plugin manifest strings). It is not connected to `PermissionEngine`, `RuntimePolicy` or a runtime approval model.
- **Evidence:** no consumer of `entry.permissions` beyond JSON output.
- **Consequences:** the inventory cannot tell whether an entry is actually permitted; a plugin with all grants and a `missing-permission` status are distinguished, but MCP/hooks/runtime permissions are not.
- **Resolution:** resolve permissions through the active policy for the target runtime and include an `effective` decision plus a reason.
- **Dependencies:** URC-06, SEC-*.
- **Regression tests:** MCP entry under read-only policy is blocked; shared MCP under Antigravity; hook denied by permission rules.
- **Confidence:** Confirmed.

### CAP-06 · Medium · Metadata and conflict handling are lossy
- **Affected component:** capability registry.
- **Location:** `src/runtime/capabilities.ts:55-59`.
- **Root cause:** a duplicate ID replaces the previous entry with `{...entry, status:"conflict"}`; the first entry's source/metadata is lost. Skills/hooks/MCP have no version. `authentication` is a string.
- **Evidence:** the map merge.
- **Consequences:** the user sees one conflicting entry, not both sources; no way to resolve.
- **Resolution:** keep a list per ID with all sources and a conflict reason; add versions where the owning system has them.
- **Dependencies:** CAP-04.
- **Regression tests:** two entries with the same ID produce a conflict containing both sources.
- **Confidence:** Confirmed.

### CAP-07 · Medium · Discovery is duplicated and uncached
- **Affected component:** capability registry.
- **Location:** `src/desktop/server.ts:1015-1025`, `:1043-1051`.
- **Root cause:** each request reloads config, plugins, discovered skills and recomputes the inventory. The same data is already assembled for `/api/bootstrap` and `/api/plugins`.
- **Evidence:** duplicate `loadConfig`/`pluginRegistry.list`/`projectSkills` calls.
- **Consequences:** extra filesystem scans and config loads per request; risk of inconsistent snapshots between endpoints.
- **Resolution:** one cached capability snapshot per workspace/config revision, invalidated on change.
- **Dependencies:** none.
- **Regression tests:** cache invalidation after a plugin install or skill import.
- **Confidence:** Confirmed.

### CAP-08 · High · No runtime-wide activation: exactly what is missing
- **Affected component:** capability activation.
- **Location:** across `src/runtime`, `src/desktop/server.ts`.
- **Root cause:** the runtimes execute their own tools/capabilities; Penguin has no adapter to inject its capabilities.
- **Evidence and missing pieces by runtime:**
  - **Penguin:** works today through native config (skills in prompt, hooks, plugins, MCP). Not routed through the registry.
  - **Codex:** App Server supports MCP server configuration, skills (`turn/start` input item `{type:"skill",name,path}`, `skills/list`), hooks/plugins via its own config, and dynamic tools (experimental). Penguin passes none of them; MCP is explicitly vendor-owned.
  - **Antigravity:** ACP supports MCP servers in session setup only. There is no ACP mechanism for Penguin skills/hooks/plugins; they could only be mounted via vendor configuration or MCP.
  - **Common:** no per-runtime capability planner, no permission mapping, no lifecycle state, no UI.
- **Consequences:** the "capability inventory" cannot fulfill the implied promise of consistent capabilities across runtimes.
- **Resolution:** implement adapters in this order: (1) MCP for Codex via thread config, (2) Codex skills via `turn/start` skill items, (3) Antigravity MCP (already HTTP-only), (4) document vendor-owned hooks/plugins as out of scope. Add a capability planner that reports `native | bridged | unsupported` with reasons.
- **Dependencies:** CAP-01, CAP-02, URC-01.
- **Regression tests:** for each runtime and capability type, an activation test asserting the runtime received the capability or a typed unsupported reason.
- **Confidence:** Confirmed.

### CAP-09 · Low · No tests exercise the registry beyond one inventory assertion
- **Affected component:** tests.
- **Location:** `test/runtime/external.test.mjs:181-183`.
- **Root cause:** only the Antigravity inventory is checked (one shared MCP entry, no secrets).
- **Evidence:** no tests for `/api/capabilities?runtime=penguin|codex|all`, statuses, conflicts or activation.
- **Consequences:** regressions in the registry are invisible.
- **Resolution:** unit tests for `capabilityInventory`/`matchCapabilities` plus a UI/API integration test.
- **Dependencies:** CAP-01..08.
- **Regression tests:** all statuses, all runtimes, conflict, untrusted, missing permission, disabled, incompatible.
- **Confidence:** Confirmed.

---

## 3. Registry maturity rating

| Dimension | Rating |
|---|---|
| Discovery | Partial (config-owned sources only) |
| Registration | None (recomputed) |
| Metadata | Partial |
| Versioning | None (plugins only) |
| Runtime compatibility | Hard-coded |
| Capability matching | Filter only |
| Permission mapping | Descriptive only |
| Lazy loading | N/A (inventory avoids loading instructions) |
| Activation / deactivation | None |
| Runtime loading | None |
| Dependency resolution | None |
| Conflict handling | Minimal |
| Error reporting | Status enum only |
| Lifecycle | None |

**Conclusion:** this is a discovery/inventory layer with a runtime-compatibility annotation. It is a useful foundation, but it is not the "unified capability registry" a multi-runtime platform needs.
