# Test Coverage and Production Readiness

**Scope:** `test/**`, test fixtures, test imports, the 0.3.0 claim of 322 passing tests, Debian/build validation.
**Independent result:** `tsx --test 'test/**/*.test.mjs'` (no build step, existing `dist/`) → **322 tests, 322 pass, 0 fail, 0 skipped**, ~27 s, with the three workbench UI tests executed against Electron via CDP. `git status` was identical before and after, so the run did not modify tracked files.

---

## 1. Suite inventory

| Area | Representative files | Assessment |
|---|---|---|
| Core loop | `test/core/loop.test.mjs`, `subagent-tool` | Strong: permissions, plan mode, truncation, max turns, abort, hooks, compaction |
| Providers | `test/llm/provider.test.mjs`, `stream`, `routing` | Strong: retries, backoff, Retry-After, timeouts, SSE, reasoning, redaction |
| Permissions | `test/permissions/engine.test.mjs` | Strong for the engine; integration with the sandbox covered indirectly |
| Sandbox | `test/sandbox/manager`, `linux` | Strong: real Bubblewrap executions, deny masks, read roots, seccomp, network |
| Sessions | `test/sessions/index.test.mjs` | Strong: persistence, variants, bounds, redaction, locking |
| MCP | `test/mcp/client.test.mjs` + fake stdio server | Good for stdio/JSON HTTP; no SSE, OAuth, resources read, hosted servers |
| Desktop backend | `test/desktop/server.test.mjs`, `chat.test.mjs` | Good: routes, approvals, sessions, MCP resources, catalog IDs |
| Desktop UI | `test/desktop/workbench.test.mjs` | Good but narrow: 3 tests; runtime UI not behaviorally tested |
| External runtimes | `test/runtime/external.test.mjs` | One integration test with hand-written fake peers |
| Installer | `test/install/install.test.mjs` | install.sh/uninstall, not .deb |
| TUI / application host | `test/tui/*`, `test/application/*` | Good for protocol/session actions |

## 2. Findings

### TST-01 · High · Runtime integration tests validate fixtures, not vendors
- **Affected component:** test architecture.
- **Location:** `test/runtime/external.test.mjs:9-121`.
- **Root cause:** the `codex`/`agy` executables are shell wrappers around a hand-written Node peer that was written to satisfy the adapter. It encodes the adapter's assumptions (for example, returning `sandbox` in `thread/start`, which the real schema does include, but also exact approval flows and config option names).
- **Evidence:** `peer` script in the test; no vendor-generated schema or real binary.
- **Consequences:** a protocol mismatch (for example `text_elements`) would not be caught. The test proves Penguin's own plumbing, not Codex/Antigravity compatibility.
- **Resolution:** generate Codex protocol types from the installed CLI in CI (`codex app-server generate-ts`) and type/fixture-check the adapter; add optional live smoke tests against real `codex`/`agy` with a throwaway workspace; record protocol fixtures per vendor version. For ACP, use the official schema/SDK.
- **Dependencies:** RUNT-05, DEBT-08.
- **Regression tests:** a schema-conformance test that parses every message the adapter sends against the vendor schema; a live smoke test gated by an env var.
- **Confidence:** Confirmed.

### TST-02 · High · Desktop/runtime tests import build output, not source
- **Affected component:** test architecture.
- **Location:** `test/desktop/workbench.test.mjs:10`, `server.test.mjs:11`, `chat.test.mjs:8`, `runtime/external.test.mjs:7` import `../../dist/desktop/server.mjs`.
- **Root cause:** the server is tested from the bundled artifact while helpers are imported from `src`.
- **Evidence:** the imports above.
- **Consequences:** a stale `dist/` makes tests pass or fail for the wrong reason. In this workspace `dist` happened to be current (built 20:41 after the 20:35 runtime sources). CI's `pretest` builds, but direct `tsx --test` runs (as in this audit) do not.
- **Resolution:** import `src/desktop/server.ts` in tests, or enforce a build hash check before tests and fail if `dist` is older than `src`.
- **Dependencies:** none.
- **Regression tests:** a meta-test asserting dist freshness, or switch imports.
- **Confidence:** Confirmed.

### TST-03 · High · No real MCP/OAuth coverage for the six catalog entries
- **Affected component:** MCP tests.
- **Location:** `test/desktop/chat.test.mjs:291-292`.
- **Root cause:** the only catalog checks are ID and OAuth-type assertions. There is no test for GitHub, Filesystem, PostgreSQL, Playwright, Slack or Google Drive setup/auth/tool execution.
- **Consequences:** catalog accuracy and OAuth are unverified; regressions are invisible.
- **Resolution:** mock authorization server + protocol fixtures for hosted entries; local smoke tests for filesystem and Playwright; a documented manual checklist for PostgreSQL and the OAuth providers.
- **Dependencies:** MCP-01, MCP-07, MCP-08.
- **Regression tests:** per-entry configure/connect/tool-call or a typed "requires OAuth" state.
- **Confidence:** Confirmed.

### TST-04 · Medium · No SSE-response test for HTTP MCP
- **Affected component:** MCP transport.
- **Location:** `test/mcp/client.test.mjs` HTTP section.
- **Root cause:** the fake HTTP server returns ordinary JSON.
- **Consequences:** MCP-02 is not covered by any test.
- **Resolution:** a server that returns `text/event-stream`, sends a notification and then the response, and keeps the connection open.
- **Regression tests:** see MCP-02.
- **Confidence:** Confirmed.

### TST-05 · Medium · Runtime Composer UI is not behaviorally tested
- **Affected component:** UI tests.
- **Location:** `test/desktop/workbench.test.mjs:607-611` asserts select IDs only.
- **Root cause:** no test switches runtime, selects a Codex/Antigravity model, checks permission presets or observes the context gauge per runtime.
- **Consequences:** runtime UI regressions reach release.
- **Resolution:** browser tests with fake runtime endpoints covering runtime switch, disabled states, permission availability, model/effort selection, context gauge, and error states.
- **Dependencies:** CMP-01..10.
- **Regression tests:** as described.
- **Confidence:** Confirmed.

### TST-06 · Medium · No capability activation tests across runtimes
- **Affected component:** capability registry.
- **Root cause:** there is nothing to test (CAP-01); the only inventory assertion is Antigravity MCP.
- **Consequences:** the central multi-runtime capability claim is unverified.
- **Resolution:** after CAP-01, a table-driven test per runtime × capability type.
- **Dependencies:** CAP-08.
- **Confidence:** Confirmed.

### TST-07 · Medium · Debian install/upgrade is not tested
- **Affected component:** release validation.
- **Location:** `scripts/build-deb.sh`; `dist/packages/code-penguin-desktop_0.3.0_amd64.deb` exists.
- **Root cause:** `test/install` covers `install.sh`/`uninstall.sh`, not `dpkg -i`, dependency resolution, or upgrade from 0.2.9 to 0.3.0.
- **Evidence:** the 0.3.0 package is well-formed (`dpkg-deb --info` shows Version 0.3.0, amd64, 93 control lines, bundled server) but no test installs it.
- **Consequences:** "Debian package validated" is not supported by evidence; upgrade regressions (conffiles, desktop entries, binary conflicts, TUI path) are unknown.
- **Resolution:** containerized install/upgrade/remove tests (fresh install, upgrade from the previous version, uninstall preserves user data).
- **Dependencies:** none.
- **Regression tests:** dpkg install/upgrade/remove matrix.
- **Confidence:** Confirmed.

### TST-08 · Medium · No security regression tests for external runtime exposure
- **Affected component:** security tests.
- **Root cause:** the external fixture checks that `OPENAI_API_KEY` is not passed and that MCP secrets are scrubbed, which is good, but there is no test of HOME/DBus/display exposure, deny-path visibility, or cleartext HTTP rejection.
- **Resolution:** add environment snapshots, deny-path probes and HTTPS enforcement tests.
- **Dependencies:** SEC-01, SEC-08, MCP-04.
- **Confidence:** Confirmed.

### TST-09 · Medium · No tests for timeout/cancel/malformed-protocol edge cases in runtimes
- **Affected component:** runtime tests.
- **Root cause:** the fixture covers happy path, approvals, cancel, crash/recover, but not request timeouts, malformed lines, 4 MB lines, unknown server requests, harness errors, or missing capabilities.
- **Resolution:** add a failure matrix (see `implementation-roadmap.md`).
- **Dependencies:** RUNT-06..08.
- **Confidence:** Confirmed.

### TST-10 · Low · Image attachments to external runtimes are untested
- **Affected component:** runtime tests.
- **Root cause:** the fixture only checks text input.
- **Resolution:** image input tests for Codex (`image`/`localImage`) and ACP (`image` capability on/off).
- **Dependencies:** RUNT-05.
- **Confidence:** Confirmed.

### TST-11 · Positive · The native and security suites are genuinely strong
- **Evidence:** real Bubblewrap executions, seccomp/network checks, symlink/hardlink denials, atomic patches, session bounds, permission rule precedence, provider retries/timeouts, UI permission persistence.
- **Assessment:** the 322 passing tests provide good confidence in the *native* platform and its desktop shell. They provide weak confidence in *multi-runtime* and *MCP* claims.

## 3. Confidence assessment for a public 0.3.0

| Claim | Confidence from tests |
|---|---|
| Native agent, sandbox and permissions | High |
| Desktop shell, sessions, approvals | High |
| Codex adapter protocol shape | Low-Medium (schema-checked by this audit, fake-peer tested only) |
| Antigravity adapter protocol shape | Low-Medium (fake-peer tested; ACP docs matched) |
| Real vendor end-to-end | Low (not tested) |
| Capability activation across runtimes | Very low (no implementation) |
| MCP OAuth / hosted servers | Very low (no implementation) |
| Debian package upgrade | Low (no test) |

**Verdict:** sufficient for an early-access release with documented limitations; not sufficient to claim a stable multi-runtime platform or production-ready MCP.
