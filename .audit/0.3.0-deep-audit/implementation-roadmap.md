# Implementation Roadmap

**Purpose:** turn the audit findings into a dependency-ordered plan with acceptance criteria.
**Assumption:** the 0.3.0 direction (vendor runtimes in the desktop) is correct; the goal is a real multi-runtime platform without regressing the native security model.

---

## Phase 0 — Verification gates (before code)

**Goal:** remove the unknowns that would invalidate any design.

| Item | Task | Acceptance |
|---|---|---|
| 0.1 | Live Codex app-server smoke test in a throwaway workspace with the installed CLI | `initialize`, `account/read`, `model/list`, `thread/start`, `turn/start` with `{type:"text"}` succeeds (resolves RUNT-05) |
| 0.2 | Live ACP smoke test with `agy acp --sandbox --login` already authenticated | `initialize`, `session/new`, a text prompt, one permission request observed |
| 0.3 | Generate Codex protocol types in CI and diff against checked-in fixtures | Adapter messages type-check against the generated schema |
| 0.4 | Confirm MCP server behavior for one hosted entry with a mock SSE server | MCP-02 reproduced and a fix test designed |
| 0.5 | Decide product policy: vendor runtime trust and secret visibility | Written decision, linked to SEC-01 |

Dependencies: none. Blockers: 0.1/0.2 must not be run against the user's real threads; use isolated `CODEX_HOME`/app data dirs in temp.

---

## Phase 1 — Runtime contract and native unification

**Findings:** RUNT-01, URC-01..05, DEBT-01.
**Goal:** one runtime interface that native, Codex and Antigravity implement.

Tasks:
1. Define `RuntimeDescriptor`, `RuntimeSession`, normalized event union, terminal states, usage shape, permission model.
2. Implement `NativeRuntime` as an adapter over `runAgentLoop`/`runCommand`.
3. Refactor `external-runs.ts` into the shared session mirror; move vendor specifics into adapters.
4. Add a shared contract test suite executed against all three adapters (fixtures for vendor ones).
5. Split `src/runtime/` into prompt and runtime modules; update `docs/ARCHITECTURE.md`.

**Acceptance:**
- The server's run handler has no `if (external.id === ...)` branches for model/effort/permission/MCP; those come from the adapter descriptor.
- A fake fourth runtime can be added with one adapter file and no shared UI/server edit.
- Contract suite passes for native, Codex, Antigravity.
- All 322 existing tests still pass.

**Dependencies:** Phase 0.1/0.2 (protocol truth). **Risk:** High (touches both run paths). **Mitigation:** keep the native adapter as a thin wrapper and run the existing suites after each step.

---

## Phase 2 — Correctness and reliability of external turns

**Findings:** RUNT-02..09, RUNT-11..13, REL-01..08, REL-12.
**Goal:** make a Codex/Antigravity turn trustworthy and lossless.

Tasks:
1. Codex: map command approvals to the approval UI; handle `item/permissions/requestApproval`, `mcpServer/elicitation/request`, `item/tool/requestUserInput`; decline grants outside the workspace. (RUNT-02)
2. Typed terminal states; surface `turn.error`; treat user cancellation as a clean stop; fix the turn-ID guard. (RUNT-03, REL-04, REL-05)
3. Codex reasoning/usage/modalities: textDelta, cached/reasoning tokens, image modality filter; send `text_elements: []`. (RUNT-04/05)
4. Antigravity: permission `allow_always`/`reject_always`, kind/locations/content in the approval, disconnect handler, `session/close`, more ACP updates. (RUNT-07..09)
5. Timeouts: per-method budgets, interrupt/cancel on timeout. (RUNT-06, REL-03)
6. Remove external caps and add explicit persistence markers. (REL-01)
7. Merge saved conversation attachments into external turns. (RUNT-13)
8. Idempotency: record the vendor turn ID; reconcile on resume before resending. (REL-02, REL-07)
9. Capture bounded, redacted stderr for diagnostics. (RUNT-11)

**Acceptance:**
- Every Codex server request the app can receive has an explicit, tested response; none fall through to `-32601` silently.
- A user stop produces exactly one "Stopped" state and no error notice.
- A 60k answer and 30k reasoning stream fully; saved transcript is bounded with markers.
- Killing the peer mid-turn then resuming warns before any resend.
- Generated-schema conformance tests pass.

**Dependencies:** Phase 1 (contract), Phase 0.1/0.2. **Risk:** High.

---

## Phase 3 — Permissions, sandbox and the Composer state model

**Findings:** CMP-01, CMP-02, CMP-08, SEC-02, SEC-04, SEC-05, SEC-09.
**Goal:** one understandable permission model.

Tasks:
1. Remove cross-runtime interference: decide policy from the runtime-specific request and project policy, not the global Penguin preset. Disable unsupported choices in the UI with reasons. (CMP-01)
2. Persist one preset per chat and one optional global default; derive the label from that single value. (CMP-02)
3. Never pair bypass with host execution without explicit confirmation; show the effective shell mode in the preset. (SEC-02)
4. Read policy: document and test the exposed set; consider default-to-workspace + explicit read roots instead of host-wide reads. (SEC-04)
5. Read roots: document the basename limitation or implement file-level grants. (SEC-05)
6. Normalize path subjects before permission matching. (SEC-09)
7. Expose shell mode, read roots, timeouts and external runtime policy in Settings. (CMP-08)

**Acceptance:**
- Selecting Workspace Write for Codex always either runs or shows a reason without being silently blocked by a Penguin preset.
- New chat after Full Access stays Full Access; the label and the `started` payload agree.
- Full Access + host execution requires a typed confirmation.
- Permission rule tests cover traversal/symlink variants.

**Dependencies:** Phase 2 (runtime policy), 0.5. **Risk:** Medium-High.

---

## Phase 4 — Capability registry and activation

**Findings:** CAP-01..09.
**Goal:** from inventory to operational capability.

Tasks:
1. Add activation adapters: native (existing config), Codex (MCP config, skill input items, vendor hooks/plugins), Antigravity (HTTP MCP only).
2. Runtime compatibility from probes, not hard-coded unions.
3. Persisted per-runtime state and a resolver (conflicts, dependencies, versions).
4. UI panel with statuses and activation.
5. Cache/invalidate the inventory.

**Acceptance:**
- A table-driven test activates a skill, an MCP server and a hook for each runtime where supported and asserts the runtime received it.
- Unsupported combinations return a typed reason shown in the UI.
- Codex's own MCP/skills are listed as vendor-managed, not "unsupported".

**Dependencies:** Phase 1/2. **Risk:** Medium.

---

## Phase 5 — MCP productionization

**Findings:** MCP-01..11, SEC-03, SEC-07.
**Goal:** real MCP integrations.

Tasks:
1. SSE-aware HTTP transport with id matching, idle timeout, notifications.
2. Protocol version negotiation and capability gating.
3. OAuth: metadata discovery, PKCE, loopback callback, encrypted access/refresh tokens, refresh/revoke, scopes. Or delegate to Codex's `mcpServer/oauth/login` for Codex-owned MCP.
4. HTTPS enforcement for all credential-bearing endpoints.
5. Reconnect/health supervisor and tool-list invalidation.
6. `resources/read` tool (allow-listed URIs, bounds, redaction).
7. Catalog: complete invocations, per-entry status, integration tests.

**Acceptance:**
- A mock Streamable HTTP server (SSE) works end-to-end.
- Slack and Google Drive complete an OAuth flow against a mock authorization server; tokens refresh and revoke.
- GitHub connects with a PAT to a mock hosted endpoint.
- Filesystem and Playwright pass a local smoke test in the sandbox.
- No credential is ever sent over http (except loopback).

**Dependencies:** Phase 2 (approvals), Phase 0.4. **Risk:** High.

---

## Phase 6 — Test architecture and release validation

**Findings:** TST-01..10, DEBT-08, DEBT-11.
**Goal:** confidence proportional to the claims.

Tasks:
1. Source-based desktop tests or a dist-freshness gate.
2. Generated/recorded protocol fixtures for Codex and ACP; vendor version matrix.
3. Runtime UI tests (runtime switch, permissions, model/effort, context gauge).
4. `.deb` install/upgrade/uninstall matrix in a container.
5. Security regression tests (env, deny paths, cleartext, approval payloads).
6. Failure-matrix tests for both runtimes.
7. Document supported vendor versions and a changelog.

**Acceptance:**
- `npm test` passes from a clean checkout with a fresh build.
- A container test installs 0.2.9, upgrades to 0.3.0, runs the app binary `--version`, removes it, and preserves user data.
- Runtime fixtures are validated against generated vendor schemas.
- Coverage report lists every runtime method as tested/unsupported.

**Dependencies:** Phases 1–5. **Risk:** Medium.

---

## Suggested release sequencing

| Release | Content | Must be true |
|---|---|---|
| 0.3.1 | Phase 2 correctness + REL-01 + CMP-01/02 + docs | No silent truncation; no cross-runtime permission blocking; schema conformance |
| 0.3.2 | Phase 1 runtime contract + native adapter | Contract suite across three adapters |
| 0.4.0 | Phase 4 capability activation (Codex MCP/skills, Antigravity MCP) | Table-driven activation tests |
| 0.4.x | Phase 5 MCP OAuth/SSE | Mock OAuth + SSE end-to-end |
| 0.5.0 | Phase 6 release validation + docs | Deb upgrade matrix green |

## Effort estimate (relative)

| Phase | Effort | Risk |
|---|---|---|
| 0 Verification | S | Low |
| 1 Runtime contract | L | High |
| 2 External correctness | L | High |
| 3 Permissions/Composer | M | Medium |
| 4 Capability activation | L | Medium |
| 5 MCP | XL | High |
| 6 Tests/release | M | Low-Medium |

## Definition of done for "unified multi-runtime platform"

1. One runtime contract implemented by all runtimes.
2. One event schema and one session mirror.
3. Capabilities discoverable, activatable and permissioned per runtime with typed unsupported reasons.
4. MCP servers usable across runtimes with real auth.
5. Contract, protocol-conformance and packaged-app tests in CI.
6. Documented trust boundaries and vendor version support.
