# Code Penguin 0.3.0 — Executive Summary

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


**Audit date:** 2026-12-11
**Auditor:** SubQ Savant 1.4
**Scope:** Current working tree, version 0.3.0 (`work/next-development`, uncommitted 0.3.0 work)
**Mode:** Read-only. No source, configuration, package metadata, dependencies, database or release artifact was modified. The only files written are these audit reports under `.audit/0.3.0-deep-audit/`.

---

## Overall assessment

Code Penguin 0.3.0 is a real, working multi-runtime prototype, not a mock. The Codex adapter speaks the official App Server JSON-RPC surface, the Antigravity adapter speaks ACP v1, both vendor CLIs are installed on this machine (`codex-cli 0.177.1`, `agy 1.5.29`), and the full 322-test suite passes when run read-only against the existing build.

It is **not yet a unified multi-runtime platform**. It is two vendor-runtime bridges attached to the existing native agent, connected by a shared desktop UI, a shared stdio RPC helper and a shared session mirror. The runtime abstraction (`AgentRuntime`) is a transport shape, not a lifecycle/session/capability/permission contract, and native Penguin does not implement it at all.

**Production readiness:** suitable for an early-access 0.3.0 with explicit limitations; **not** ready to be marketed as a stable multi-runtime platform or a finished MCP integration. The desktop's own permission/sandbox design remains the strongest part; the external runtime security boundary and the MCP authentication story are the weakest.

## What is verified true from the 0.3.0 report

| Claim | Verdict |
|---|---|
| Codex integrated through the official Codex App Server | **Partially confirmed.** Uses `codex app-server --listen stdio://` and documented methods; a meaningful subset is implemented. |
| Antigravity integrated through the official Agent Client Protocol | **Partially confirmed.** Uses `agy acp --sandbox` and ACP v1; a meaningful subset is implemented. |
| Both runtimes work inside the packaged desktop Composer | **Implemented, not verified end-to-end.** Protocol fixtures pass; no live vendor session was started during this read-only audit. |
| Capability inventory for Skills, Plugins, Hooks and MCP | **Confirmed as an inventory.** It is not an activation or execution layer. |
| Six MCP catalog entries | **Confirmed as metadata** (GitHub, Filesystem, PostgreSQL, Playwright, Slack, Google Drive; Brave also remains). Only Brave has had any prior operational attention. |
| Runtime-specific sessions, streaming, permissions and usage metadata | **Partially implemented**, with materially different fidelity per runtime. |
| 322 tests pass | **Confirmed.** Independently run: 322 tests, 322 pass, 0 fail, 0 skipped. |
| Production build and Debian package validated | **Partially confirmed.** `dist/` is current and a well-formed 0.3.0 `.deb` exists; there is no installation/upgrade validation evidence. |

## Most important findings

1. **RUNT-01 / URC-01 (High) — Native Penguin is outside the runtime contract.** `AgentRuntime` is implemented only by Codex and Antigravity. The desktop branches between the native CLI loop and `runExternalChat`, with runtime-specific code in the server and renderer. Three runtimes, two architectures.

2. **CAP-01 / CAP-04 (High) — The capability registry cannot activate anything.** `capabilityInventory()` is a read-only snapshot; `matchCapabilities()` is used only by `/api/capabilities` and a bootstrap count. There is no adapter that mounts a skill, hook or plugin into Codex or Antigravity, and Codex is hard-coded as supporting no Penguin capability. MCP sharing to Antigravity is the only cross-runtime activation.

3. **MCP-01 / SEC-07 (High) — OAuth is not implemented.** Slack and Google Drive are catalog metadata only. There is no authorization endpoint, callback, PKCE, token storage, refresh or revocation. The UI deliberately hides "Configure" for OAuth entries, so they cannot be added from the catalog at all.

4. **MCP-02 (High) — The HTTP MCP client cannot consume a long-lived SSE response.** `HttpMcpClient.post()` reads the entire response body to completion and then takes the *last* `data:` event. Streamable HTTP servers that keep the stream open or send multiple events will hang until the 30 s timeout or return the wrong event. This matters for exactly the hosted servers in the catalog.

5. **RUNT-02 (High) — Codex command-execution approvals are always declined**, and `item/permissions/requestApproval`, `mcpServer/elicitation/request` and `item/tool/requestUserInput` are unanswered. Codex can therefore not use its shell escalation path, request extra permissions, or ask the user a question.

6. **SEC-01 (High) — External runtimes run outside Penguin's sandbox and deny list.** The vendor CLIs are spawned on the host with an allow-listed environment. Codex's and Antigravity's own sandboxes apply, but `~/.ssh`, `~/.config`, keyrings and similar Penguin-denied paths are not denied to them. Their models can receive whatever the vendor sandbox allows the runtime to read. This is disclosed in `docs/RUNTIMES.md`, but it is a trust-boundary change users must consciously accept.

7. **CMP-01 (High) — Cross-runtime permission interference.** A global Penguin preset of *Read Only* blocks starting Antigravity and blocks explicitly selecting *Workspace Write* for Codex, because the server checks `activePermissionPreset()` rather than the runtime-specific choice or project policy. The UI offers the choice and the run then rejects it.

8. **REL-01 (High) — External output is silently bounded.** Live external text is capped at 52,000 characters and reasoning at 28,000; saved content is capped at 10,000 and saved reasoning at 4,000. Reasoning truncation has no marker.

9. **RUNT-05 (High, unverified)** — Codex `UserInput` text is sent as `{type:"text",text}` while the generated 0.177.1 schema declares `text_elements` as required. If serde does not default it, every Codex turn fails. The official docs example omits it, so this needs a live check, not an assumption.

10. **TST-01 / TST-02 (High) — The runtime tests cannot prove vendor compatibility.** The only runtime integration test uses hand-written fake `codex`/`agy` peers that implement the adapter's own assumptions, and desktop tests import `dist/` rather than `src/`.

11. **SEC-02 (High) — Full Access can combine with host execution.** If the persisted shell sandbox is `off`, the Full Access preset sets `bypass` approvals while keeping host execution. There is no confirmation step or prominent warning for that combination.

12. **MCP-03 (Medium) / MCP-04 (High) — HTTP MCP is behind the current protocol and allows cleartext credentials.** The client pins MCP `2024-11-05`, and only Basic auth enforces HTTPS; Bearer/API-key/custom-header credentials may be sent over plain HTTP to a non-loopback host.

## The five central questions

1. **Can Codex, Antigravity and native Penguin operate through one coherent runtime architecture?**
   Not yet. They share a desktop UI, a stdio RPC helper and a session mirror, but not a runtime lifecycle contract. Native Penguin does not implement `AgentRuntime`; the event models differ; the renderer and server contain per-runtime branches.

2. **Can Skills, Plugins, Hooks and MCP be discovered, activated, permissioned and executed consistently across runtimes?**
   No. They can be *discovered* consistently (one inventory), but activation exists only for Penguin, MCP sharing exists only for Antigravity, and permissions are runtime-specific by design. Codex owns its own skills/plugins/hooks/MCP configuration.

3. **Is the permission and sandbox architecture secure?**
   The native path is layered and defensible (approval policy + Bubblewrap + deny list), with the residual risks of unrestricted reads and a finite deny list. The external-runtime path delegates the security boundary to vendors and widens the trust boundary substantially. It is acceptable for a local single-user developer tool, not for untrusted repositories or multi-tenant use.

4. **Is the MCP architecture production-ready?**
   No. OAuth is absent, SSE response handling is incomplete, the protocol version is old, there is no health monitoring or reconnection, resources are discoverable but unreadable, and no hosted catalog server has an integration test.

5. **What prevents Code Penguin from becoming a stable, extensible multi-runtime desktop platform?**
   The absence of a real runtime contract (lifecycle, sessions, events, tools, permissions, usage, errors), the absence of a capability-activation layer, runtime-specific branching in shared code, and a test architecture that validates fixtures rather than vendors.

## Top ten to fix first

1. RUNT-05 Codex input schema compatibility (verify against a live app-server).
2. MCP-02 SSE response handling.
3. MCP-01 / SEC-07 OAuth (at least a design and a delegated path via Codex for Codex-owned MCP).
4. CMP-01 cross-runtime permission interference.
5. REL-01 external output truncation and markers.
6. SEC-01 explicit consent + sandbox/masking strategy for vendor runtimes.
7. RUNT-02 Codex approval/permission request coverage.
8. URC-01 / RUNT-01 define one runtime contract and bring native Penguin into it (or explicitly declare native as a separate runtime class).
9. CAP-01 / CAP-04 capability activation adapters and per-runtime state.
10. TST-01 / TST-02 generated protocol fixtures and source-based desktop tests.

## Report index

- `runtime-comparison.md`
- `runtime-architecture.md`
- `capability-registry.md`
- `mcp-audit.md`
- `security-audit.md`
- `composer-audit.md`
- `reliability-audit.md`
- `test-coverage.md`
- `technical-debt.md`
- `implementation-roadmap.md`
