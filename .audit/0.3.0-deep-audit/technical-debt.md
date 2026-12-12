# Technical Debt

**Scope:** dead code, duplicate systems, legacy architecture, naming, documentation drift and maintenance risks.
**Verdict:** 0.3.0 added a real runtime subsystem on top of a monolithic desktop server and a second application host. The main debt is architectural duplication, not dead one-off functions.

---

## 1. Findings

### DEBT-01 · Medium · `src/runtime/` mixes prompt-layer code with external runtime adapters
- **Location:** `src/runtime/prompt.ts`, `settings.ts` vs `agent.ts`, `codex.ts`, `antigravity.ts`, `rpc.ts`, `registry.ts`, `capabilities.ts`.
- **Root cause:** the directory name already meant "system prompt/runtime settings" in 0.2.x; 0.3.0 added vendor runtime integration there.
- **Consequences:** `docs/ARCHITECTURE.md` describes `src/runtime/` as prompt layers only, and developers looking for runtime adapters may look elsewhere.
- **Resolution:** split into `src/prompt/` (core prompt, settings) and `src/agents/` or `src/runtimes/` (adapters, registry, capabilities).
- **Regression risk:** imports only; mechanical.
- **Tests:** none needed beyond typecheck.

### DEBT-02 · Medium · Desktop monoliths
- **Location:** `src/desktop/server.ts` (~1858 lines), `src/desktop/app.js` (~3500 lines).
- **Root cause:** routing, runtime orchestration, MCP, permissions, sessions, UI state and rendering all live in two files.
- **Consequences:** hard to review, test and extend; runtime-specific branches concentrate here.
- **Resolution:** split the server into route modules (sessions, mcp, runtime, capabilities, run) and the renderer into runtime/composer/chat/settings modules. Keep the browser test harness.
- **Regression risk:** Medium.
- **Tests:** existing desktop suite plus module-level tests.

### DEBT-03 · Medium · Two application hosts
- **Location:** `src/application/host.ts` (TUI JSON host) and `src/desktop/server.ts` (desktop HTTP host).
- **Root cause:** both orchestrate sessions, providers, runs and approvals with different transports.
- **Consequences:** duplicated session/provider/run logic; fixes must be applied twice (for example run leases, chat settings, attachments).
- **Resolution:** one application service layer with thin TUI and HTTP transports.
- **Regression risk:** High (touches both frontends).
- **Tests:** shared service tests plus both transports.

### DEBT-04 · Medium · Two event and session-mirror models
- **Location:** native NDJSON events vs external `RuntimeEvent`/`external-runs`; `ChatSettings` mixes model, reasoning, permission, runtime selection and runtime configuration.
- **Root cause:** incremental additions to a session schema that now carries several domains.
- **Consequences:** rendering branches, payload filtering hacks (`runtimeLink` events removed from API), and no schema version for `ChatSettings`.
- **Resolution:** versioned session metadata with typed sub-records; one event schema (URC-02).
- **Regression risk:** High (migration of existing sessions needed).

### DEBT-05 · Low · Static runtime unions and registry
- **Location:** `src/runtime/agent.ts:4`, `registry.ts`.
- **Root cause:** `RuntimeId` and `externalRuntimes` are compile-time literals.
- **Consequences:** adding a runtime edits types, registry, UI and server.
- **Resolution:** a descriptor registry with runtime modules implementing the contract; keep a literal union only for compile-time safety if desired.
- **Regression risk:** Low.

### DEBT-06 · Medium · Architecture documentation is stale
- **Location:** `docs/ARCHITECTURE.md:36-61`.
- **Root cause:** the module table still says `src/runtime/` is prompt layers and does not mention Codex/Antigravity, `external-runs.ts`, or the runtime contract.
- **Consequences:** contributors get a wrong map.
- **Resolution:** update the module table, add a runtime section, and link `docs/RUNTIMES.md`.
- **Regression risk:** None.

### DEBT-07 · Low · Release hygiene
- **Location:** repository root.
- **Root cause:** `docs/RUNTIMES.md`, `AGENTS.md`, `pnpm-lock.yaml` and `pnpm-workspace.yaml` are untracked while `README.md` links RUNTIMES. The repo has both npm and pnpm lockfiles.
- **Consequences:** a fresh clone lacks the runtime doc; package-manager ambiguity.
- **Resolution:** commit the intended files, remove the unused lockfile, and add a changelog for 0.3.0.
- **Regression risk:** None.

### DEBT-08 · Medium · Hand-written protocol types instead of vendor schemas
- **Location:** `src/runtime/codex.ts`, `antigravity.ts`, `rpc.ts`.
- **Root cause:** messages are typed as `Record<string, unknown>` and parsed by hand.
- **Consequences:** field drift is undetected (RUNT-05 is the concrete example). Codex can generate TypeScript/JSON Schema; ACP publishes a schema and SDKs.
- **Resolution:** check generated/schema types into a vendor-versioned fixture and type the adapter boundaries; validate outgoing messages in tests.
- **Regression risk:** Medium.

### DEBT-09 · Low · Legacy MCP registry
- **Location:** `src/mcp/client.ts` `MCP_SERVERS` registry.
- **Root cause:** a pre-manager simple registry remains.
- **Consequences:** two ways to register clients; unclear ownership.
- **Resolution:** remove if unused (verify consumers first).

### DEBT-10 · Low · Duplicated configuration surfaces
- **Location:** `ChatSettings.permissionPreset` + `DesktopPreferences.defaults.permissionPreset` + legacy `defaults.permission`/`sandbox`; `RuntimeSelection` in both preferences and session.
- **Consequences:** migration and precedence complexity (CMP-01/02).
- **Resolution:** one persisted model per concern with documented precedence and a migration.

### DEBT-11 · Medium · No changelog or compatibility policy for runtimes
- **Location:** docs.
- **Root cause:** runtime support depends on external CLI versions (`codex 0.177.1`, `agy 1.5.29` were current here) but no supported range is documented.
- **Consequences:** users cannot know whether their CLI is supported; protocol drift will break silently.
- **Resolution:** record tested vendor versions and a compatibility matrix; fail with a clear message outside the range.

### DEBT-12 · Low · Test fixtures duplicate production logic
- **Location:** `test/runtime/external.test.mjs`, `test/mcp/fakeServer.mjs`.
- **Root cause:** fixtures were written by reading the adapter.
- **Consequences:** false confidence (TST-01).
- **Resolution:** generate from vendor schemas or record real traffic with redaction.

## 2. Dead / unused abstractions

| Item | Evidence | Action |
|---|---|---|
| `MCP_SERVERS` registry | No production consumer found outside the module | Verify and remove |
| `RuntimeEvent` `activity.output` only used by external runs | `agent.ts:35` | Keep, but unify with tool lifecycle |
| `RuntimeModel.defaultModel` | Used only by Codex model list | Keep |
| `RuntimeConfiguration` | Only Antigravity populates it | Generalize or rename |
| `matchCapabilities` | Only `/api/capabilities` and a bootstrap count | Part of CAP-01 |
| Legacy `defaults.permission` | Kept for migration after removal from UI | Migrate and remove |

## 3. Legacy architecture

1. Native agent loop (CLI-first) as the center of the system.
2. Desktop HTTP server layered on it.
3. External runtimes bolted on as a second run path.
4. TUI application host as another frontend.
5. MCP client from the pre-runtime era, now also used by external runtimes.

The 0.3.0 direction is right, but the layering is `native core ← desktop ← external runtimes`, rather than `runtime contract ← adapters ← desktop`. RUNT-01/URC-01 describe the fix.

## 4. Maintenance risk ranking

| Risk | Level | Why |
|---|---|---|
| Vendor protocol drift | High | Hand-written parsing, no schema checks, fast-moving CLIs |
| MCP spec drift | High | Pinned to 2024-11-05 |
| Runtime-specific UI branches | High | Every runtime edit touches shared code |
| Desktop/server monolith | Medium | Large blast radius per change |
| Duplicate application hosts | Medium | Double implementation of run/session logic |
| Documentation drift | Medium | ARCHITECTURE already stale |
| Test flakiness from real timers/HTTP | Low-Medium | Timeout tests use real short timers |
