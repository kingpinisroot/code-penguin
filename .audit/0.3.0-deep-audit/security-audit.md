# Security Audit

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


**Scope:** permission engine, sandbox, desktop HTTP API, external runtime transport, MCP credentials, session storage, approval UI.
**Method:** source review plus the official Codex/ACP protocol surfaces. No exploit was run against the system; findings are classified as confirmed design/code issues, unverified assumptions, or positives.

**Threat model assumption:** Code Penguin is a single-user local developer tool. The relevant adversaries are (a) untrusted repository content and model output, (b) a malicious process on the same machine, (c) a compromised/misconfigured vendor runtime or MCP server, and (d) accidental over-permissioning.

---

## 1. What is solid

- **Local HTTP interface (SEC-P1).** 32-byte random token compared with `timingSafeEqual`, Host header validation, Origin check on all non-GET requests, strict CSP, `no-store`, no inline scripts. The token is moved from the URL fragment to `sessionStorage` and removed from the address bar. Static assets contain no secrets.
- **Native sandbox (SEC-P2).** Bubblewrap with user/PID/IPC/UTS/cgroup namespaces, seccomp filter, `no_new_privs`, capability drop, private `/proc`, `/dev`, `/tmp`, workspace-only writable mount, masks for denied/irregular/multiply-linked files, and a failure-closed policy. Real integration tests execute commands in it.
- **Write confinement (SEC-P3).** Built-in write tools reject workspace escapes, `..`, and symlink components; `applyPatch` validates every target; writes are atomic.
- **Credential storage (SEC-P4).** Desktop provider/MCP secrets are encrypted with the OS keyring; plaintext secrets are rejected in config; tokens are redacted from errors, prompts, session events and runtime output.
- **Session isolation (SEC-P5).** Owner-only files, safe IDs, run leases, bounded sizes, and runtime thread IDs excluded from API payloads.
- **Least privilege for vendor runtimes (SEC-P6).** The vendor child receives an allow-listed environment (no provider API keys), and MCP sharing requires an explicit per-server checkbox and HTTPS.

## 2. Findings

### SEC-01 · High · External runtimes run outside Penguin's sandbox and deny list
- **Affected component:** runtime transport, trust boundary.
- **Location:** `src/runtime/rpc.ts:24-26`; spawned directly with host privileges. `docs/RUNTIMES.md:20` discloses vendor rules.
- **Root cause:** Codex and Antigravity are separate host processes. Penguin's `SandboxManager`, deny paths (`~/.ssh`, `~/.config`, `~/.aws`, keyrings, …) and network policy do not wrap them.
- **Evidence:** the vendor process is spawned by `runtimeRpc`, not by `SandboxManager`; the vendor CLI applies its own sandbox (`codex` sandbox mode, `agy acp --sandbox`).
- **Exploitability:** not a remote exploit, but a prompt-injected repository can ask the vendor agent to read any file the vendor sandbox exposes and send it to the vendor model. The Penguin deny list is not applied, so credentials outside the vendor's own restrictions may be disclosed.
- **Consequences:** a user who trusts Penguin's deny list may be surprised that Codex/Antigravity can read other files. The external model receives that data.
- **Resolution:** either run vendor CLIs inside a Penguin outer sandbox with deny masks, or present an explicit trust dialog listing what the vendor runtime can access and document the difference. Minimize `HOME` by pointing vendor auth at specific files. Never claim Penguin's sandbox applies to vendor turns.
- **Dependencies:** RUNT-13, SEC-08.
- **Regression tests:** environment snapshot; a fixture that attempts to read a deny-listed file and asserts either denial (if outer sandbox added) or the documented behavior; UI consent text.
- **Confidence:** Confirmed (design), impact depends on vendor sandbox.

### SEC-02 · High · Full Access can combine with host execution
- **Affected component:** permission presets, sandbox selection.
- **Location:** `src/desktop/app.js:2485-2570`; `src/desktop/server.ts:1561-1578`.
- **Root cause:** the Full Access preset sets `permission-mode=bypass` but deliberately preserves `defaults.sandbox`. If that legacy value is `off`, the run is host execution with no approval prompts.
- **Evidence:** `overrides.sandbox` is not changed for full-access; `createRuntimeSandbox(..., mode)` returns `off` when configured; `HostExecutionProvider` is used.
- **Exploitability:** one click plus a legacy/configured `sandbox.mode=off`. A prompt-injected task then runs arbitrary shell commands as the user with no approval.
- **Consequences:** complete host compromise potential (data loss, credential theft).
- **Resolution:** never pair bypass with `off` without an explicit, prominent confirmation; show the effective shell mode in the preset; consider forbidding `off` for the desktop entirely or requiring a typed confirmation. Keep read-only/workspace-write as the default.
- **Dependencies:** CMP-01.
- **Regression tests:** full-access + off requires confirmation; full-access + read-only stays read-only; the label shows the shell mode.
- **Confidence:** Confirmed.

### SEC-03 · High · MCP credentials may transit cleartext HTTP
- **Affected component:** HTTP MCP client.
- **Location:** `src/mcp/client.ts:443-449`, `:483-507`.
- **Root cause/evidence:** only Basic auth enforces HTTPS; bearer/API-key/header are sent to any configured URL.
- **Exploitability:** network attacker on a shared segment, or a misconfigured `http://` endpoint.
- **Resolution / tests:** see MCP-04.
- **Dependencies:** MCP-04.
- **Confidence:** Confirmed.

### SEC-04 · Medium-High · Unrestricted native reads against a finite deny list
- **Affected component:** read policy, sandbox deny list.
- **Location:** `src/sandbox/manager.ts:14-17`; `src/tools/fsutil.ts` read resolution; `src/sandbox/linux.ts` read roots.
- **Root cause:** the 0.3.0 architecture intentionally allows reads outside the workspace; the deny list is a fixed set of common secret locations and basenames. Many sensitive files are not listed (`~/.bash_history`, `~/.zsh_history`, `~/.gitconfig`, `~/.local/share` app data not under keyrings, `~/.cache`, browser profiles outside `~/.config`, `/etc` service credentials readable by the user, other users' world-readable files, etc.).
- **Evidence:** `DEFAULT_DENY_PATHS` enumeration; read tools no longer workspace-confine.
- **Exploitability:** a prompt-injected repository or model can ask the agent to read a file and include it in a response, unless denied.
- **Consequences:** credential/private-data disclosure to the model provider.
- **Resolution:** keep deny rules but add an explicit read-consent model: default reads to workspace + configured read roots; require approval or an explicit setting for host-wide reads. At minimum document the exact exposed set and add common credential stores. Never treat the deny list as a complete boundary.
- **Dependencies:** A-01 read policy.
- **Regression tests:** each default deny path; a synthetic unlisted secret is readable only when the policy says so; prompt injection cannot exfiltrate a denied file.
- **Confidence:** Confirmed.

### SEC-05 · Medium · Shell read roots cannot enforce basename deny rules
- **Affected component:** Bubblewrap read roots.
- **Location:** `src/sandbox/linux.ts` read-root block.
- **Root cause:** absolute deny paths are masked, but basename rules (`.env`, `.ssh`, `.npmrc`, …) cannot be enumerated across an arbitrary host tree. A read root therefore exposes matching files inside it to the shell.
- **Evidence:** the code comment itself states this; `isPathDenied` handles basenames only for tool-resolved paths.
- **Exploitability:** owner must configure a read root; a prompt-injected command can then read `.env` files under it.
- **Consequences:** secret disclosure despite an apparent deny list.
- **Resolution:** document prominently; prefer read roots that contain no credentials; optionally support file-level read grants instead of directory roots; or use an overlay that hides basename matches (expensive but possible).
- **Dependencies:** SEC-04.
- **Regression tests:** a `.env` under a read root is visible (documented) or hidden (if implemented); an absolute deny path is masked.
- **Confidence:** Confirmed.

### SEC-06 · Medium · ACP approval UI relies on agent-authored text
- **Affected component:** Antigravity approvals.
- **Location:** `src/runtime/antigravity.ts:47-63`.
- **Root cause/evidence:** the request includes `toolCall.kind`, `locations`, and content, but only `title` and `rawInput` are forwarded. ACP security guidance says to describe the operation from kind/locations/content and show commands and paths in full.
- **Consequences:** the user may approve a file write or shell command without seeing the target path.
- **Resolution:** include kind, locations and content in `ToolApprovalRequest` args/description; render diffs for edit kinds.
- **Dependencies:** RUNT-07.
- **Regression tests:** approval payload contains all locations; deny if the path is outside the workspace.
- **Confidence:** Confirmed.

### SEC-07 · Medium · No OAuth token lifecycle means long-lived pasted tokens
- **Affected component:** MCP authentication.
- **Location:** `src/desktop/app.js:2220`; `docs/RUNTIMES.md:28`.
- **Root cause:** OAuth is absent (MCP-01), so the only way to use an OAuth server is to paste a bearer token, if accepted. There is no refresh, scope display, or revocation.
- **Consequences:** long-lived credentials in the keyring, manual rotation, and no way to know what was granted.
- **Resolution:** implement OAuth (MCP-01) or delegate it to a runtime that does.
- **Dependencies:** MCP-01.
- **Regression tests:** token refresh, revoke, scope display.
- **Confidence:** Confirmed.

### SEC-08 · Medium · Vendor runtime environment includes session services
- **Affected component:** runtime transport.
- **Location:** `src/runtime/rpc.ts:24-25`.
- **Root cause:** `DBUS_SESSION_BUS_ADDRESS`, `DISPLAY`, `WAYLAND_DISPLAY`, `XDG_RUNTIME_DIR`, `HOME`, `CODEX_HOME`, `CLOUDSDK_CONFIG` are inherited.
- **Consequences:** the vendor CLI (and anything it runs) can reach the user's session bus, keyring prompts and display. Needed for vendor auth and sandboxing, but a wider boundary than the minimal set.
- **Resolution:** document per runtime; consider separate auth and run steps with a narrower run environment.
- **Dependencies:** SEC-01.
- **Regression tests:** environment allowlist snapshot per runtime.
- **Confidence:** Confirmed.

### SEC-09 · Low-Medium · Permission rule patterns match unresolved text
- **Affected component:** permission engine.
- **Location:** `src/permissions/engine.ts` `permissionSubject`/`matchRule`.
- **Root cause:** `{path}` is matched as supplied; no workspace normalization or realpath. A rule like `src/.*` can be bypassed with `./src/../etc/passwd` or a symlink alias.
- **Evidence:** the engine does not receive the workspace; the sandbox later resolves the path.
- **Consequences:** allow rules may match more than intended, though the write sandbox still confines writes and deny basenames still apply to real paths in read tools. In host sandbox mode the permission rule is the main guard.
- **Resolution:** normalize path subjects against the workspace before matching, and match both lexical and real paths.
- **Dependencies:** SEC-04.
- **Regression tests:** traversal and symlink variants do not match a workspace allow pattern.
- **Confidence:** Confirmed.

### SEC-10 · Low · Approval requests expire silently after five minutes
- **Affected component:** approval flow.
- **Location:** `src/desktop/server.ts:1663-1680`.
- **Root cause:** `setTimeout(deny, 300_000)` auto-denies with no countdown and no reason.
- **Consequences:** a user who walks away returns to a denied tool explained as "Permission denied by user".
- **Resolution:** show a countdown, send an explicit `expired` reason, and let the user extend.
- **Regression tests:** expiry event and UI text.
- **Confidence:** Confirmed.

### SEC-11 · Medium · Vendor thread state lives outside Penguin's protected session store
- **Affected component:** external sessions.
- **Location:** `src/desktop/external-runs.ts:72-86`; `src/sessions/index.ts:67-77`.
- **Root cause:** Penguin stores a mirror + vendor thread ID; the conversation itself is in Codex/Antigravity storage. Deleting the Penguin session does not delete the vendor thread.
- **Consequences:** "Delete chat" may not delete the underlying conversation; the user's data remains with the vendor.
- **Resolution:** document; offer a vendor-side delete/archive capability where available; don't imply full deletion.
- **Regression tests:** delete flow explains vendor retention; optional vendor archive call.
- **Confidence:** Confirmed.

## 3. The Full Access vs Workspace Write display issue

**Classification:** a combination of UI state, persistence, and backend defaults.

- **UI state:** the preset lived only in `state.permission` and was cleared on new chat, message commit and continue (`app.js` 0.2.9 behavior).
- **Persistence:** it was never stored per chat or globally; only `defaults.permission` + `defaults.sandbox` were.
- **Backend:** runs applied the saved defaults and the preset separately; `Custom` was a derived label, not a mode.
- **Runtime propagation:** the preset was sent per run and applied correctly, but the label reverted as soon as the ephemeral state was cleared.

**0.3.0 state:** Penguin presets are persisted per chat and globally and no longer cleared after a run (verified). Codex presets are stored in `state.runtimePermission` (not global) and in the session after a run; a new Codex chat defaults to Read Only. Antigravity is always runtime-managed. The remaining cross-runtime bug is CMP-01 (a Penguin read-only preset blocks other runtimes). The display and runtime can still diverge for Codex when the server rejects `workspace-write` because the global preset is read-only (the UI offers it, the run refuses it).

## 4. Path traversal, symlinks and sandbox enforcement (summary)

- Session IDs, skill imports, memory imports, MCP names, runtime thread IDs and desktop request bodies are validated.
- Built-in writes reject symlink components; reads resolve the real path and apply deny rules to both.
- The native sandbox is tested with real executions; the external runtime sandbox is vendor-owned.
- Residual: hardlinked files are rejected by the native tools but a vendor runtime is not subject to Penguin's check; read roots can expose basename matches; the deny list is finite.

## 5. Severity summary

| Severity | Findings |
|---|---|
| High | SEC-01, SEC-02, SEC-03 |
| Medium | SEC-04, SEC-05, SEC-06, SEC-07, SEC-08, SEC-11 |
| Low | SEC-09, SEC-10 |
| Positives | SEC-P1 … SEC-P6 |
