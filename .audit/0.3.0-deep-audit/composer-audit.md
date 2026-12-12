# Composer and Context Intelligence Audit

> **Post-audit addendum (same working tree, follow-up implementation):**
> Several findings in this snapshot were remediated after the audit:
> MCP OAuth (MCP-01/SEC-07) with PKCE, metadata discovery, dynamic client
> registration, encrypted token storage and refresh; incremental SSE response
> handling (MCP-02); MCP protocol 2025-06-18 negotiation (MCP-03); cleartext
> credential refusal on non-loopback HTTP (MCP-04/SEC-03); a uniform
> Read Only / Workspace Write / Full Access mapping for all three runtimes with
> an explicit Full Access confirmation (CMP-01/CMP-02/SEC-02); visible retry and
> phase status, and the SSE keepalive idle-timeout fix.
> The architectural findings that remain open are the runtime contract,
> capability activation, vendor trust boundaries and real-vendor testing.


**Scope:** `src/desktop/app.js` (runtime selector, model/effort/permission controls, context gauge, context dialog), `src/desktop/index.html`, `src/desktop/model-usage.js`, `src/desktop/server.ts` (bootstrap/runtime endpoints).
**Verdict:** the Composer is feature-rich and visually coherent, but its runtime state model is per-runtime ad hoc and the context gauge has different fidelity per runtime. The most serious issue is cross-runtime permission interference.

---

## 1. Composer inventory

| Element | Location | State source | Persistence |
|---|---|---|---|
| Runtime selector | `app.js:255-277`, `index.html` `#runtime` | `state.draftRuntime` / `session.runtime` | Session only; disabled for an existing chat |
| Codex model/effort | `app.js:219-235` | `codexDrafts` map / `session.settings.runtimeSelection` | Session (after run) |
| Antigravity model/effort | `app.js:201-217` | `antigravityDrafts` / `runtimeConfiguration` + `runtimeSelection` | Session (after run) |
| Penguin provider/model | `app.js` `renderModel` | provider profiles + `session.settings.model` | Session / desktop prefs |
| Penguin reasoning | `#reasoning-mode` | `/api/reasoning` + drafts | Session |
| Permission selector | `app.js:2485-2570` | `state.permission` / `state.runtimePermission` / prefs preset | Per chat + global (Penguin); per chat (Codex); none (Antigravity) |
| Attachments | `#pending-attachments` | draft maps | Message + conversation sources |
| Context gauge | `#context-indicator` (ring) + `#context-label` | `latestModel()` from session events or live metadata | Derived |
| Context dialog | `app.js:3355+` | same | Modal |
| Capability visibility | runtime note only | `bootstrap.capabilities.activeCount` | Derived |

## 2. Findings

### CMP-01 · High · Cross-runtime permission interference
- **Affected component:** permission preset resolution.
- **Location:** `src/desktop/server.ts:1535-1551`; `src/desktop/app.js:2485-2520`.
- **Root cause:** the server tests `configured = activePermissionPreset(runPrefs, config)` (a global Penguin preset) when deciding whether Codex/Antigravity may run. A global *Read Only* preset therefore blocks Antigravity entirely and blocks Codex *Workspace Write* even when the user explicitly selected it.
- **Evidence:** the Antigravity guard rejects `configured === "read-only"`; Codex rejects workspace-write when configured is read-only; the renderer still offers Workspace Write for Codex.
- **Consequences:** users see an offered choice that the backend refuses; switching runtimes requires changing a global Penguin setting; confusing 400 errors.
- **Resolution:** base policy checks on the *runtime-specific* request (and on project configuration `permissions.mode`/`sandbox.mode` if a project-wide safety policy is intended), not on the ephemeral/global Penguin UI preset. Disable unsupported choices in the UI with a reason.
- **Dependencies:** URC-06.
- **Regression tests:** read-only global preset + Codex workspace-write request; read-only global + Antigravity; UI reflects the backend decision.
- **Confidence:** Confirmed.

### CMP-02 · Medium · Codex permission preset is not globally persisted and has two sources
- **Affected component:** Codex permission state.
- **Location:** `app.js:2485-2490`, `:2502-2520`.
- **Root cause:** `activePermissionPreset()` for Codex returns `state.runtimePermission ?? session.settings.permissionPreset ?? read-only`. `persistPermissionPreset(id, false)` does not update the global default. `state.runtimePermission` is cleared by `selectSession`/`resetChat`.
- **Consequences:** every new Codex chat starts Read Only; the displayed value can come from two places; after a run, the session reload may disagree with the in-memory value.
- **Resolution:** one persisted per-chat value as the source of truth, plus an optional "remember for new chats" global default (as for Penguin). Render only the resolved value.
- **Dependencies:** CMP-01.
- **Regression tests:** select workspace-write, run, reopen, new chat; each shows the intended value.
- **Confidence:** Confirmed.

### CMP-03 · Medium · Context gauge fidelity differs by runtime and is partly unverified
- **Affected component:** context gauge.
- **Location:** `app.js:3323-3350`; `src/runtime/codex.ts:105-113`; `src/runtime/antigravity.ts:84-91`; `src/core/loop.ts` native usage.
- **Root cause:** each runtime reports a different quantity:
  - **Native:** last request prompt tokens (reported or estimated) + window from provider metadata or a manual model limit; Anthropic cached tokens included via `contextTokens`.
  - **Codex:** `tokenUsage.last.inputTokens` + `modelContextWindow`; cached/reasoning tokens ignored.
  - **Antigravity:** `usage_update.used` + `size`; no token breakdown or cost.
- **Consequences:** the same gauge means different things per runtime; cross-runtime comparison is misleading. The label "Last request context" is honest for native, approximate for Codex, session-cumulative for Antigravity.
- **Resolution:** a common `RuntimeUsage` shape with explicit `used`, `window`, `source`, `kind` (request vs session), cached/reasoning fields and cost; render the kind.
- **Dependencies:** RUNT-04.
- **Regression tests:** per-runtime fixture with known usage; assert the gauge label and dialog fields.
- **Confidence:** Confirmed.

### CMP-04 · Medium · Capability registry is invisible in the Composer
- **Affected component:** runtime capability visibility.
- **Location:** `app.js:270`; `server.ts:1015-1025`, `:1051`.
- **Root cause:** only `activeCount` for Penguin is rendered. `/api/capabilities` is not called by the renderer.
- **Consequences:** users cannot see which skills/MCP/hooks are available to the selected runtime, despite the registry existing.
- **Resolution:** a per-runtime capability summary in the Composer (counts by type, blocked reasons) with a link to a detail panel.
- **Dependencies:** CAP-03.
- **Regression tests:** runtime switch updates the visible list; blocked capability shows a reason.
- **Confidence:** Confirmed.

### CMP-05 · Medium · Runtime identity is not shown in the chat list
- **Affected component:** session list.
- **Location:** `server.ts:618-626` adds `runtime` to session payload; `listSessions` metadata has no runtime; `app.js renderSessions` shows only title and date.
- **Consequences:** users cannot tell a Codex/Antigravity chat from a Penguin chat before opening it, nor after opening whether branch/edit actions are available.
- **Resolution:** persist a runtime label in the session meta and render a badge; disable unsupported actions up front.
- **Dependencies:** URC-05.
- **Regression tests:** session list shows the runtime; external actions are hidden.
- **Confidence:** Confirmed.

### CMP-06 · Low · Antigravity has no pre-session model/effort discovery
- **Affected component:** Antigravity picker.
- **Location:** `app.js:201-217`; `src/runtime/antigravity.ts` has no `models()` implementation.
- **Root cause:** configuration is discovered only after a session is opened and a turn has run.
- **Consequences:** the first turn always uses vendor defaults; the picker says "Start a turn to discover…".
- **Resolution:** implement `models(cwd)` by opening a short-lived session or use an ACP list method if advertised; cache it.
- **Dependencies:** RUNT-10.
- **Regression tests:** picker populated before the first prompt.
- **Confidence:** Confirmed.

### CMP-07 · Low · Context indicator matching and staleness
- **Affected component:** context snapshot.
- **Location:** `app.js:3323-3350`.
- **Root cause:** the external match is `latest.providerId === runtime` plus the *current draft* model; a runtime-side model change (config update) is not reflected in `state.session.settings` until the run is saved. The indicator is always enabled and the label can refer to a previous model.
- **Consequences:** a stale percentage may be shown for the newly selected model.
- **Resolution:** persist configuration changes as they arrive; include a model identity in the gauge and hide it when it doesn't match.
- **Regression tests:** switch the model via a config update; the gauge resets until new usage arrives.
- **Confidence:** Confirmed (staleness logic), impact low.

### CMP-08 · Medium · Runtime and sandbox settings have no UI
- **Affected component:** settings.
- **Location:** `server.ts` runtime settings route; `index.html` Run defaults.
- **Root cause:** `sandbox.mode`, `sandbox.readPaths`, provider timeouts and per-runtime MCP assignment (beyond the checkbox) are file-only or absent. The runtime diagnostics shows values but cannot edit the shell mode.
- **Consequences:** users cannot tune the very settings that determine the external runtime policy; the Composer's "Custom" refers to invisible configuration.
- **Resolution:** expose shell isolation, read roots, timeouts and external-runtime policy in Settings, with validation and explanation.
- **Regression tests:** settings round-trip and effect.
- **Confidence:** Confirmed.

### CMP-09 · Low · Context label and ring are split
- **Affected component:** composer layout.
- **Location:** `index.html` `#context-indicator` (ring in controls) and `#context-label` (meta row).
- **Root cause:** the button contains only the ring; the label is a sibling outside it.
- **Consequences:** the accessible name and visual text are disconnected; the click target is only the 14 px ring.
- **Resolution:** put the label inside the button or associate it with `aria-labelledby`.
- **Regression tests:** accessibility tree exposes one name; the whole label is clickable.
- **Confidence:** Confirmed.

### CMP-10 · Medium · Runtime expansion requires bespoke UI code
- **Affected component:** Composer architecture.
- **Location:** `app.js:190-277`, `index.html` runtime selection blocks.
- **Root cause:** each runtime has its own DOM block and JS renderer; there is no descriptor-driven form.
- **Consequences:** every new runtime edits shared HTML/JS; inconsistent UX.
- **Resolution:** a runtime-provided configuration schema (`models`, `efforts`, `policies`, `auth`) rendered by one generic component.
- **Dependencies:** URC-01, URC-04.
- **Regression tests:** adding a fake runtime descriptor renders without touching app.js.
- **Confidence:** Confirmed.

## 3. Context intelligence assessment

- **Provider-reported usage:** used when available (native, Codex, Antigravity).
- **Cached usage:** included for Anthropic native (`contextTokens`), not for Codex (cachedInputTokens ignored), unavailable for Antigravity.
- **Estimated usage:** native only; clearly prefixed with `~`. External runtimes never estimate.
- **Maximum context:** native from provider metadata or a manual per-model limit; Codex from `modelContextWindow`; Antigravity from `usage_update.size`. If absent, "not configured"/"Unavailable" is shown; no value is invented.
- **Remaining context:** shown in the dialog when a window is known.
- **Cross-runtime data:** kept in separate session events with different metadata shapes; not normalized.

**Trustworthiness verdict:** trustworthy for native when the model matches; trustworthy for Codex/Antigravity only as far as their protocol fields go. The gauge does not currently present a single comparable meaning across runtimes, and it should label the measurement kind explicitly.
