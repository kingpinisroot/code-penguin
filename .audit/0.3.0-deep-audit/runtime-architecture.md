# Runtime Architecture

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


**Scope:** `src/runtime/`, `src/desktop/external-runs.ts`, `src/desktop/server.ts`, `src/desktop/app.js`, `src/cli.ts`, `src/core/loop.ts`, `docs/RUNTIMES.md`
**Method:** source trace plus protocol verification against the official Codex App Server docs and generated 0.177.1 schema, and ACP v1.

---

## 1. Current architecture

```text
Desktop renderer (app.js)
  runtime selector / per-runtime pickers / permission selector / context gauge
        │  POST /api/run { runtime, runtimeSelection, permissionPreset, … }
        ▼
Desktop server (server.ts)
  ├─ native branch ──────────────► main() → runCommand → runAgentLoop (core/loop.ts)
  │                                  permission engine, sandbox, tools, provider adapters
  └─ external branch ────────────► runExternalChat (external-runs.ts)
                                     │
                                     ├─ codexRuntime.run()  ── runtimeRpc ── codex app-server (stdio JSONL)
                                     └─ antigravityRuntime.run() ── runtimeRpc ── agy acp --sandbox (stdio JSON-RPC 2.0)
                                     │
                                     └─ local session mirror (JSONL) + NDJSON events to renderer
```

Three runtime identities are defined in `src/runtime/agent.ts:4` (`penguin`, `codex`, `antigravity`), but only the two external ones implement `AgentRuntime` (`agent.ts:61-68`). The native path is the pre-existing CLI/loop path.

## 2. Execution and event flows

### 2.1 External turn

```text
app.js runChat
  → server /api/run
      resolve requested session and runtimeLink
      reject runtime changes for an existing chat
      resolve permission policy per runtime
      validate attachments against the Penguin sandbox
      claim session lease
  → runExternalChat
      runtime.run(turn)
        ├─ spawn vendor CLI via runtimeRpc
        ├─ initialize + authenticate check
        ├─ open/resume thread or session
        ├─ onThread(threadId):
        │     create local session if new, claim it,
        │     append runtimeLink + runtimeSelection meta,
        │     append user event, send "session" to renderer
        ├─ stream text/reasoning/activity/usage events
        └─ resolve or throw
      finally:
        append assistant mirror (content ≤10k, reasoning ≤4k, tools ≤6k)
        append tool summary and run metadata
        send "result" {durationMs, firstTokenMs, stopReason}
  → server sends "finished" {code, stopped}
```

### 2.2 Native turn

`server.ts` spawns `main()` in-process with `desktop` callbacks. The loop emits `message_start`, `message_delta {delta}`, `message_reasoning {text|delta}`, `tool_start/end/error`, `model_usage`, `message` and finally `result`. The external path emits `message_delta {text}` (cumulative), `message_reasoning {text}` (cumulative), `runtime_activity`, and no `tool_start/end`.

### 2.3 Cancellation

```text
user Stop → /api/stop → active.abort.abort()
  → runtimeAbort: cancel() (Codex turn/interrupt, ACP session/cancel)
  → after 2.5 s: rpc.stop() kills the vendor process
  → pending JSON-RPC requests reject with a transport error
  → external-runs finally marks runtimeInterrupted and sends "result"
  → server catch sends "error"; "finished" has stopped=true
```

The UI shows "Stopped" but an error notice is commonly shown as well (REL-04).

---

## 3. Findings

### RUNT-01 · High · Native Penguin is outside the runtime abstraction
- **Affected component:** desktop runtime orchestration.
- **Location:** `src/runtime/agent.ts:61-68`, `src/desktop/server.ts:1397-1407`, `src/desktop/server.ts:1682-1718`.
- **Root cause:** `AgentRuntime` was introduced for vendor CLIs only. The native agent is invoked through `main()` with a completely different option and event surface.
- **Evidence:** `externalRuntimes` contains only `codex` and `antigravity` (`src/runtime/registry.ts:1-4`); the server's `if (external && externalPolicy)` selects the external path and otherwise calls `main()`.
- **Consequences:** every lifecycle, permission, event, usage or recovery change must be implemented twice; native cannot be selected by generic runtime code; tests must cover two models.
- **Resolution:** either (a) implement `AgentRuntime` for native Penguin as an adapter over `runAgentLoop`, or (b) formally declare two runtime classes (in-process vs external) and make the shared contract only the desktop event/session layer. Option (a) is required for the "unified multi-runtime platform" goal.
- **Dependencies:** URC-01, URC-02.
- **Regression tests:** a contract test suite executed against all three `AgentRuntime` implementations; native must pass session create/resume/stream/cancel/permission/usage scenarios.
- **Confidence:** Confirmed.

### RUNT-02 · High · Codex approval and client-request coverage is incomplete
- **Affected component:** Codex adapter.
- **Location:** `src/runtime/codex.ts:65-78`.
- **Root cause:** Only `item/commandExecution/requestApproval` (always declined) and `item/fileChange/requestApproval` are handled. Other server requests fall through to `-32601` (`src/runtime/rpc.ts:68-72`).
- **Evidence:** Generated `ServerRequest` union includes `item/permissions/requestApproval`, `mcpServer/elicitation/request`, `item/tool/requestUserInput`, `item/tool/call`, `applyPatchApproval`, `execCommandApproval`. The adapter handles two.
- **Consequences:** Codex cannot escalate a blocked command, request extra sandbox permissions, ask the user a question, or use MCP elicitation. Shell tasks inside the sandbox still work, but the agent's recovery paths are crippled.
- **Resolution:** map command approvals to the existing `approve()` callback with a validated command/cwd and explicit allow/deny; return `decline` for anything outside the workspaces; implement requestUserInput and elicitation as explicit UI dialogs or decline them with a documented reason. Never auto-accept sandbox grants.
- **Dependencies:** SEC-01, URC-06.
- **Regression tests:** schema-generated fixtures for each server request; allow/deny; grantRoot decline; permission request with a path outside the workspace; user-input round trip.
- **Confidence:** Confirmed.

### RUNT-03 · High · Codex turn failures and cancellations are conflated
- **Affected component:** Codex adapter, external run status.
- **Location:** `src/runtime/codex.ts:114-118`, `src/runtime/codex.ts:61-64`, `src/desktop/external-runs.ts:115-145`.
- **Root cause:** `turn/completed` maps every non-completed status to a generic error, ignores `turn.error`, and a user cancellation kills the transport after 2.5 s, which rejects with a transport error.
- **Evidence:** Generated `TurnStatus` is `completed | interrupted | failed | inProgress` and `Turn.error: TurnError | null`.
- **Consequences:** users cannot distinguish a model failure from their own stop; partial output is marked interrupted even when the runtime completed with an error; error messages lose vendor detail.
- **Resolution:** carry a typed termination (`completed | cancelled | failed`) with a vendor error message into `RuntimeEvent`/run result; treat `interrupted` after a user abort as a clean stop; only mark `runtimeInterrupted` for genuine incomplete runs.
- **Dependencies:** URC-03.
- **Regression tests:** status interrupted after stop; status failed with error text; disconnect mid-turn.
- **Confidence:** Confirmed.

### RUNT-04 · Medium · Codex reasoning, usage and modality data are partial
- **Affected component:** Codex adapter.
- **Location:** `src/runtime/codex.ts:28-32`, `:87-88`, `:105-113`, `:151-158`.
- **Root cause:** only summary reasoning deltas, only `inputTokens/outputTokens/totalTokens`, and no `inputModalities` check.
- **Evidence:** Generated `TokenUsageBreakdown {totalTokens,inputTokens,cachedInputTokens,cacheWriteInputTokens,outputTokens,reasoningOutputTokens}`; `Model.inputModalities`; `ServerNotification` includes `item/reasoning/textDelta`.
- **Consequences:** reasoning shown is the vendor summary rather than the full readable reasoning; context accounting may omit cache/reasoning; images are sent to text-only models and rejected upstream.
- **Resolution:** consume `item/reasoning/textDelta` as an additional reasoning source; report cached and reasoning tokens separately where available; filter image inputs by the selected model's `inputModalities`.
- **Dependencies:** CMP-03.
- **Regression tests:** generated-schema fixture for token breakdown; text-only model rejects image before turn/start; reasoning text + summary ordering.
- **Confidence:** Confirmed (schema), behavior impact partially unverified.

### RUNT-05 · High (unverified) · Codex text input omits a schema-required field
- **Affected component:** Codex adapter.
- **Location:** `src/runtime/codex.ts:151-158`.
- **Root cause:** sends `{type:"text",text}` without `text_elements`; generated `UserInput` declares `text_elements: Array<TextElement>` as required.
- **Evidence:** `codex app-server generate-ts` 0.177.1 output for `UserInput`; official docs example omits the field.
- **Consequences:** if serde does not default it, every Codex prompt fails with invalid params; if it does, no impact. Must be verified against a live server, not assumed.
- **Resolution:** send `text_elements: []` (harmless if defaulted) and add a live-protocol smoke test; consider `localImage` for local files.
- **Dependencies:** TST-01.
- **Regression tests:** a live or schema-generated app-server round trip; text-only prompt; image prompt.
- **Confidence:** Unverified (schema evidence, docs contradiction).

### RUNT-06 · Medium · RPC request timeouts do not cancel the vendor operation
- **Affected component:** runtime transport.
- **Location:** `src/runtime/rpc.ts:93-111`; `src/runtime/codex.ts:139-159`; `src/runtime/antigravity.ts:105-119`.
- **Root cause:** the generic 20 s timeout rejects the local promise only. The caller's `finally` kills the process; no interrupt/cancel is sent.
- **Evidence:** `request()` rejects but leaves the request pending in the runtime; `runtimeAbort` is only wired to the user signal.
- **Consequences:** slow thread setup or a config change fails; the vendor may still be executing work; a retry can duplicate a turn.
- **Resolution:** per-method timeouts (setup longer, prompt long), and on timeout send the matching interrupt/cancel before terminating; surface a typed timeout error.
- **Dependencies:** REL-03.
- **Regression tests:** a fixture that delays `thread/start` past the timeout asserts an interrupt is sent; a delayed `set_config_option`; a prompt longer than a short configured timeout.
- **Confidence:** Confirmed.

### RUNT-07 · Medium · Antigravity permission mapping is narrow and under-informs the user
- **Affected component:** Antigravity adapter, approval UI.
- **Location:** `src/runtime/antigravity.ts:47-63`.
- **Root cause:** only `allow_once`/`reject_once` are mapped; the approval payload contains title and rawInput only.
- **Evidence:** ACP `PermissionOptionKind` includes `allow_always`/`reject_always`; security guidance says clients should describe the operation from `kind`, `locations` and content and show commands/paths in full.
- **Consequences:** agents offering only always-options get `cancelled`; the user may approve without seeing the affected paths.
- **Resolution:** map `allow_always` to an explicit "Allow always (agent-remembered)" decision; render kind, locations and content; never infer approval from the title.
- **Dependencies:** SEC-06.
- **Regression tests:** option sets with only always kinds; tool call with locations; deny path.
- **Confidence:** Confirmed.

### RUNT-08 · Medium · Antigravity connection loss and cancellation lifecycle
- **Affected component:** Antigravity adapter.
- **Location:** `src/runtime/antigravity.ts:24-46`, `:140-151`.
- **Root cause:** no `rpc.disconnected` handler (unlike Codex at `codex.ts:64`); on cancel the process is killed after 2.5 s.
- **Evidence:** `runtimeAbort` (`rpc.ts:129-139`); `close()` rejects pending requests (`rpc.ts:37-49`).
- **Consequences:** a lost connection surfaces as a generic transport error; a cancel may do the same; the `prompting` flag is not reset until `finally`.
- **Resolution:** register a disconnect handler that resolves the run with a typed error; on cancel, wait for the `session/prompt` cancelled stop reason before killing; mark cancelled as a clean stop.
- **Dependencies:** URC-03, REL-04.
- **Regression tests:** kill the fixture during prompt; cancel and assert stopReason cancelled; assert no error notice for a user stop.
- **Confidence:** Confirmed.

### RUNT-09 · Medium · Antigravity ignores a large share of ACP session updates
- **Affected component:** Antigravity adapter, desktop event model.
- **Location:** `src/runtime/antigravity.ts:64-92`.
- **Root cause:** only `config_option_update`, message/thought chunks, tool calls and usage are mapped.
- **Evidence:** ACP `SessionUpdate` union also includes plan/plan_update/plan_removed, available_commands_update, current_mode_update, session_info_update, notice, compaction, user_message_chunk, session_message*, subagent_update.
- **Consequences:** no plan display, no slash-command list from the agent, no mode changes, no notices, no compaction, no subagent visibility, no user message replay; the Composer cannot reflect the agent state.
- **Resolution:** map the high-value updates into `RuntimeEvent` variants (plan, commands, mode, notice, compaction, subagent) or explicitly document them unsupported.
- **Dependencies:** URC-02, CMP-04.
- **Regression tests:** one fixture per mapped update; ignored updates must not crash.
- **Confidence:** Confirmed.

### RUNT-10 · Medium · Session setup and recovery limits for Antigravity
- **Affected component:** Antigravity adapter.
- **Location:** `src/runtime/antigravity.ts:94-111`, `:146-151`.
- **Root cause:** `session/load` replay is ignored (by design) but still bounded by the 20 s RPC timeout; `session/close` is never used; `authMethods`/`systemPrompt` are ignored.
- **Evidence:** ACP v1 session setup and authentication docs.
- **Consequences:** large threads may fail to reopen; resources may remain active in the agent until process exit; auth flows other than the CLI cannot be initiated.
- **Resolution:** longer setup timeout; call `session/close` when advertised before shutdown; use `systemPrompt` only with an explicit product decision; support `authenticate` or document CLI-only auth.
- **Dependencies:** RUNT-06.
- **Regression tests:** load a long fixture session; close capability; auth-required error mapping.
- **Confidence:** Confirmed.

### RUNT-11 · Low · Vendor stderr is discarded
- **Affected component:** runtime transport.
- **Location:** `src/runtime/rpc.ts:26`.
- **Root cause:** `stdio: ["pipe","pipe","ignore"]`.
- **Evidence:** no stderr capture anywhere in the runtime adapters.
- **Consequences:** startup failures and crashes show only "disconnected"; diagnosing an install/auth problem requires running the vendor CLI manually.
- **Resolution:** capture a bounded stderr tail, redact it with the same secret set, and include it only in the failure message (never in normal logs).
- **Dependencies:** SEC-10.
- **Regression tests:** a fixture that writes a secret to stderr and exits; the UI error must contain a redacted diagnostic.
- **Confidence:** Confirmed.

### RUNT-12 · Low · Runtime environment is broader than the minimum
- **Affected component:** runtime transport.
- **Location:** `src/runtime/rpc.ts:24-25`.
- **Root cause:** the allowlist includes `DBUS_SESSION_BUS_ADDRESS`, `DISPLAY`, `WAYLAND_DISPLAY`, `XDG_RUNTIME_DIR`, `HOME`, `CODEX_HOME`, `CLOUDSDK_CONFIG`.
- **Evidence:** allowlist regex.
- **Consequences:** the vendor CLI can reach the session bus/keyring and the display. This is needed for vendor auth and sandboxing, but it widens the trust boundary.
- **Resolution:** document it; consider a minimal per-runtime environment and a separate auth step.
- **Dependencies:** SEC-08.
- **Regression tests:** environment snapshot assertion per runtime.
- **Confidence:** Confirmed.

### RUNT-13 · Medium · External runs ignore saved conversation attachments
- **Affected component:** server external branch.
- **Location:** `src/desktop/server.ts:1704`, `src/desktop/external-runs.ts:59-62`.
- **Root cause:** `turn.attachments` is only `messageAttachments`; the session's persisted attachments and the attachments embedded in history are not merged (the native path does merge them at `server.ts:1745-1747`).
- **Evidence:** native attachment map includes `requestedSession.attachments` and history attachments; external passes only the current message.
- **Consequences:** a user who adds a file to the conversation's sources expects it to be available; it is not sent to Codex/Antigravity.
- **Resolution:** merge the same attachment set; validate each path with the runtime policy; document that folders are references, not uploads.
- **Dependencies:** RUNT-01.
- **Regression tests:** attach a file to the conversation, run externally, assert it appears in the runtime prompt/attachments.
- **Confidence:** Confirmed.

### URC-01 · High · The runtime contract is a transport shape, not a runtime contract
- **Affected component:** `src/runtime/agent.ts`.
- **Location:** `src/runtime/agent.ts:61-68`.
- **Root cause:** `AgentRuntime` exposes only `id`, `label`, `command`, `loginCommand`, optional `models`, `run`. There is no lifecycle, authentication, session, capability, permission, usage, error or recovery interface.
- **Evidence:** the interface definition; server special-cases at `server.ts:1323-1327`, `1535-1551`, `1685-1701`; renderer special-cases at `app.js:190-270`, `2485-2520`.
- **Consequences:** each runtime is integrated by editing shared code; no contract test can be written; new runtimes require a redesign of the UI.
- **Resolution:** define a runtime descriptor and a session/turn contract:
  ```
  RuntimeDescriptor { id, label, command, auth, capabilities, limits }
  RuntimeSession { open/resume/close, models(), configuration(), prompt(turn), cancel(), status() }
  RuntimeEvent { lifecycle | text | reasoning | tool | plan | usage | permission | notice | error }
  RuntimePermissionModel { policy mapping, approval kinds }
  RuntimeUsage { contextTokens, contextWindow, input, output, cached, reasoning, cost }
  ```
  Implement it for native, Codex and Antigravity; keep vendor-specific code inside adapters.
- **Dependencies:** RUNT-01.
- **Regression tests:** a shared contract suite run against all three runtimes.
- **Confidence:** Confirmed (architectural).

### URC-02 · High · Two divergent event vocabularies
- **Affected component:** desktop event model.
- **Location:** `src/desktop/external-runs.ts:87-113`, `src/desktop/server.ts:1797-1819`, `src/desktop/app.js:2819-2851`.
- **Root cause:** native emits `message_delta {delta}`, `delta`, `tool_start/tool_end/tool_error`; external emits `message_delta {text}` (cumulative), `message_reasoning {text}` and `runtime_activity`.
- **Evidence:** handler branches in `app.js` (`data.text ?? entry.text + data.delta`, `if (runtime !== "penguin") append(messageNode(...))`).
- **Consequences:** renderer complexity, inconsistent tool presentation (live vs reload), no shared UI tests, easy regressions.
- **Resolution:** one event schema with explicit delta-vs-snapshot semantics and a tool lifecycle (`started`, `updated`, `completed`, `failed`) used by all runtimes.
- **Dependencies:** URC-01.
- **Regression tests:** event conformance tests per runtime; renderer snapshot tests for text/reasoning/tool/usage.
- **Confidence:** Confirmed.

### URC-03 · High · No lifecycle, error or completion model
- **Affected component:** runtime contract, external runs.
- **Location:** `src/runtime/agent.ts:33-37`, `src/desktop/external-runs.ts:115-145`.
- **Root cause:** `RuntimeEvent` has no lifecycle/error variant; completion is "the promise settled"; `runtimeInterrupted` is inferred from a boolean.
- **Evidence:** `completed = true` only after `runtime.run` resolves; `stopReason` is `completed ? complete : signal.aborted ? aborted : undefined`.
- **Consequences:** failed vs interrupted vs cancelled vs timed out are not representable; the UI cannot show an accurate state; session mirroring cannot distinguish causes.
- **Resolution:** typed terminal state in the run result (`completed | cancelled | failed | timedOut | disconnected`) with a vendor error code/message; persist it in the run metadata.
- **Dependencies:** RUNT-03, RUNT-08.
- **Regression tests:** each terminal state from a fixture; UI status mapping.
- **Confidence:** Confirmed.

### URC-04 · Medium · Runtime-specific logic leaks into shared code
- **Affected component:** desktop server and renderer.
- **Location:** `src/desktop/server.ts:1323-1327`, `:1535-1551`, `:1685-1701`; `src/desktop/app.js:190-270`, `:2485-2520`, `:3323-3335`.
- **Root cause:** model/effort/permission/MCP policy is written as `if (external.id === "codex"|"antigravity")` in the server and renderer.
- **Evidence:** the branches above; the renderer has separate `codexDrafts`, `antigravityDrafts`, `renderCodexSelection`, `renderAntigravitySelection`.
- **Consequences:** every new runtime duplicates UI and policy; shared code cannot be reasoned about generically.
- **Resolution:** runtime-provided capabilities and configuration descriptors rendered generically; policy decisions returned by the adapter, not the server.
- **Dependencies:** URC-01.
- **Regression tests:** adding a fake third runtime in a test should require only an adapter, not shared-code edits.
- **Confidence:** Confirmed.

### URC-05 · Medium · The minimum change for extensibility
- **Affected component:** architecture.
- **Location:** whole runtime stack.
- **Root cause:** no single contract; the three runtimes differ in transport, tools, permissions and events.
- **Evidence:** reports `runtime-comparison.md` and `capability-registry.md`.
- **Consequences:** without it, 0.4.0 will add a fourth bespoke branch.
- **Resolution (minimum viable):**
  1. One `RuntimeSession` interface with `open/resume/prompt/cancel/close` and typed terminal states.
  2. One event union with delta/snapshot semantics and a tool lifecycle.
  3. One configuration descriptor (models, efforts, policies) rendered generically by the Composer.
  4. One capability activation interface (`canActivate`, `activate`, `deactivate`) with per-runtime adapters.
  5. One usage shape (context tokens/window/source, input/output/cached/reasoning/cost).
  6. A contract test suite run against native, Codex and Antigravity fixtures.
- **Dependencies:** URC-01..04.
- **Regression tests:** contract suite; fake runtime plugin test.
- **Confidence:** Recommendation.

---

## 4. Recommended unified architecture

```text
                 ┌──────────────────────────────────────────────┐
 Composer ──────►│ RuntimeDescriptor registry                   │
                 │  native | codex | antigravity | future       │
                 └───────────────┬──────────────────────────────┘
                                 │ capabilities, config schema, auth
                                 ▼
                 ┌──────────────────────────────────────────────┐
                 │ RuntimeSession (one contract)                │
                 │  open/resume/close, models(), prompt(),      │
                 │  cancel(), permission reply, usage()         │
                 └───────┬───────────────┬──────────────┬───────┘
                         │               │              │
                  NativeAdapter     CodexAdapter   AntigravityAdapter
                  (runAgentLoop)    (app-server)   (ACP)
                         │               │              │
                         └───────────────┴──────────────┘
                                 │ normalized events
                                 ▼
             Session mirror + NDJSON transport + renderer (one schema)
                                 ▲
             Capability registry ─┘  (inventory + activation adapters)
```

The key design rule: **the runtime decides what it can do; the shared layer decides how it is presented and persisted.** Current code does the opposite in several places (shared server decides Codex/ACP policy).

## 5. Lifecycle and race notes

- `turn/completed` can be processed before `turnId` is known; the guard `(turnId && params.turnId && params.turnId !== turnId)` accepts any turn when `turnId` is undefined (`codex.ts:79-80`). A resumed thread that replays a completion could end the run early. `excludeTurns: true` reduces but does not prove the absence of such notifications.
- Cancellation is asynchronous: the process can be killed while the vendor is still finalizing; the local mirror may record `runtimeInterrupted` for a turn the vendor completed.
- `rpc.finish()` can wait up to 3 s; the server run remains active during that time.
- No automatic retry of external turns is the correct default; the remaining gap is detecting whether the vendor turn is still running after a disconnect before offering a resend.
