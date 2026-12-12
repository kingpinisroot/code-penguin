# Reliability and Performance Audit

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


**Scope:** provider adapters, native loop, external runtime transport (`src/runtime/rpc.ts`, `codex.ts`, `antigravity.ts`, `external-runs.ts`), desktop streaming (`app.js`), session persistence.
**Verdict:** the native path has mature timeout/retry/cancellation handling after 0.2.9. The external runtime paths have bounded but lossy streaming, weak cancellation semantics, and no idempotency guarantee across interruptions.

---

## 1. Timeout and retry inventory

| Layer | Timeout | Retry | Notes |
|---|---|---|---|
| Native provider connect | 30 s connect budget | 5 retries, exponential + jitter | `requestDeadline` (`stream.ts`) |
| Native provider stream idle | 120 s, reset per chunk | Same | Configurable via `model.timeoutMs` |
| Native MCP HTTP | 30 s whole request | None | `requestSignal` |
| Native MCP stdio request | 30 s | None | Per request |
| Bash tool | 30 s default, 300 s max | None | Kills the process group |
| Codex RPC setup (`initialize`, `thread/start|resume`, `model/list`) | 20 s | None | `rpc.ts:93` |
| Codex `turn/start` request | 20 s | None | Response returns quickly; streaming is via notifications |
| Codex turn deadline | 30 min | None | Starts after `turn/start` |
| Codex `turn/interrupt` | 2.5 s | None | Then transport stop after 2.5 s |
| Antigravity `initialize`/`session/*` setup | 20 s | None | Includes `session/load` replay |
| Antigravity `session/prompt` | 30 min | None | Explicit |
| Antigravity cancel | notification + 2.5 s | None | Then process stop |
| Native desktop approval | 5 min | None | Auto-deny |
| Desktop run stream | none (client); server abort on response close | None | |

## 2. Findings

### REL-01 · High · External output is silently bounded at several layers
- **Affected component:** external runtime streaming and persistence.
- **Location:** `src/desktop/external-runs.ts:93`, `:96`, `:121-123`.
- **Root cause:** `answer = (answer + delta).slice(0, 52_000)`, `reasoning = (...).slice(0, 28_000)`, saved content 10,000 with a marker, saved reasoning 4,000 **without** a marker.
- **Evidence:** the code above; the marker exists only for content.
- **Consequences:** long Codex/Antigravity answers and reasoning are cut in the UI and more severely in the transcript after reload. Reasoning loss is silent.
- **Resolution:** stream without a display cap (or a very high, configurable one); persist with the same explicit truncation marker used in `sessions/index.ts`; keep the 64 KiB event bound.
- **Dependencies:** A-04/A-05 reasoning architecture.
- **Regression tests:** a 60k external answer and 30k reasoning stream fully; saved event is bounded and marked; reload shows the marker.
- **Confidence:** Confirmed.

### REL-02 · Medium · External prompts have no idempotency guarantee
- **Affected component:** external runs, session mirror.
- **Location:** `src/desktop/external-runs.ts:72-86`, `:116-145`; `docs/RUNTIMES.md:18`.
- **Root cause:** no turn ID or idempotency key is stored before sending; on disconnect the local mirror marks the turn interrupted, but the vendor thread may have executed tools. Resending the same prompt can duplicate effects.
- **Evidence:** the docs explicitly say no automatic retry after connection loss; there is no recovery probe.
- **Consequences:** duplicate file changes, commands or messages after a disconnect.
- **Resolution:** record the vendor turn ID when available; on resume, query the thread status (Codex `thread/read`, ACP session state) and reconcile before allowing a resend; present "the runtime may have completed this turn" to the user.
- **Dependencies:** RUNT-03, URC-03.
- **Regression tests:** kill the peer after a tool call; reopen; assert the UI warns and does not silently resend.
- **Confidence:** Strong indication.

### REL-03 · Medium · RPC request timeout does not cancel the vendor operation
- **Affected component:** runtime transport.
- **Location:** `src/runtime/rpc.ts:93-111`.
- **Root cause:** only the local promise is rejected; no interrupt/cancel is sent.
- **Consequences:** the vendor may continue; the finally kills the process, leaving the vendor thread in an unknown state; a retry can duplicate a turn.
- **Resolution:** on timeout, send the runtime's interrupt/cancel then stop; expose a typed timeout error.
- **Dependencies:** RUNT-06.
- **Regression tests:** delayed setup request asserts an interrupt; vendor state is reconciled.
- **Confidence:** Confirmed.

### REL-04 · Medium · Cancellation commonly surfaces as an error
- **Affected component:** external run termination.
- **Location:** `src/runtime/codex.ts:61-64`; `src/runtime/antigravity.ts:44-46`; `src/runtime/rpc.ts:129-139`; `src/desktop/external-runs.ts:144`.
- **Root cause:** after 2.5 s the process is stopped, pending requests reject with a transport error, and the error propagates before a clean cancelled terminal state can be recorded.
- **Consequences:** the UI shows "Stopped" but also an error notice; the session is marked interrupted; logs look like a failure.
- **Resolution:** treat `signal.aborted` as a clean cancellation in the runtime result; suppress the transport error; mark the turn `cancelled`.
- **Dependencies:** URC-03.
- **Regression tests:** stop during text, reasoning and tool call; assert one clean "Stopped" and no error notice.
- **Confidence:** Confirmed.

### REL-05 · Medium · Turn completion can be accepted before the turn ID is known
- **Affected component:** Codex adapter.
- **Location:** `src/runtime/codex.ts:79-80`, `:114-118`.
- **Root cause:** the guard `(turnId && params.turnId && params.turnId !== turnId)` does not reject when `turnId` is undefined.
- **Consequences:** a delayed notification from a previous turn on a resumed thread could resolve the current run immediately.
- **Resolution:** reject notifications until `threadId` and `turnId` are both known (except the events that establish them), or match on `turn/start` result before accepting completion.
- **Dependencies:** none.
- **Regression tests:** fixture sends a stale `turn/completed` before `turn/started`; the run must ignore it.
- **Confidence:** Strong indication.

### REL-06 · Medium · Antigravity has no disconnect hook
- **Affected component:** Antigravity adapter.
- **Location:** `src/runtime/antigravity.ts:24-46`, `:146-151`.
- **Root cause:** unlike Codex (`rpc.disconnected(end)`), no handler is registered; pending `session/prompt` rejects on close, but the adapter state is only cleaned in `finally`.
- **Consequences:** generic transport errors, no structured disconnect state, no chance to preserve the session ID before exit.
- **Resolution:** register a disconnect handler and map it to a typed terminal state; preserve `sessionId` in the session mirror.
- **Dependencies:** URC-03.
- **Regression tests:** kill the peer during prompt; assert a clear "disconnected" message and a resumable session.
- **Confidence:** Confirmed.

### REL-07 · Medium · No recovery detection after external disconnect
- **Affected component:** external runs.
- **Location:** `src/desktop/external-runs.ts:115-145`; `src/desktop/server.ts:1396-1407`.
- **Root cause:** the local mirror records interruption, but the next turn simply resumes the vendor thread and sends a new prompt. It neither checks nor reports whether the previous vendor turn is still running.
- **Consequences:** queued/duplicated turns, interleaved output, confusing thread state.
- **Resolution:** query thread status on resume (Codex `thread/read`/status, ACP session state), wait or cancel before the new prompt, and surface it.
- **Dependencies:** REL-02.
- **Regression tests:** disconnect mid-turn; resume; assert the server waits/interrupts/reports.
- **Confidence:** Strong indication.

### REL-08 · Low · Live and reloaded tool activity render differently
- **Affected component:** renderer.
- **Location:** `src/desktop/app.js:2847-2850`; `external-runs.ts:131-133`.
- **Root cause:** external tool activity is a status line/`runtime_activity` live, but the saved tool message renders as a tool card after reload (or as a plain message live).
- **Consequences:** the transcript changes appearance after reload; users cannot correlate activity IDs with results.
- **Resolution:** one tool event lifecycle with IDs, rendered identically live and from storage.
- **Dependencies:** URC-02.
- **Regression tests:** live DOM vs reloaded DOM for the same tool call.
- **Confidence:** Confirmed.

### REL-09 · Low · Unbounded renderer maps
- **Affected component:** renderer memory.
- **Location:** `src/desktop/app.js:193-199` (`codexDrafts`, `antigravityDrafts`, `codexCatalogs`).
- **Root cause:** maps keyed by composer/session/project are never evicted.
- **Consequences:** slow growth over a long-running desktop session.
- **Resolution:** evict on session deletion/reset and bound the catalog cache.
- **Regression tests:** delete sessions and assert the map size drops.
- **Confidence:** Confirmed.

### REL-10 · Low · Long sessions are fully re-rendered
- **Affected component:** renderer.
- **Location:** `src/desktop/app.js` `renderMessages`.
- **Root cause:** every message is rebuilt into the DOM on each render.
- **Consequences:** large conversations become sluggish; no virtualization.
- **Resolution:** keyed incremental rendering or virtualization.
- **Regression tests:** 1,000-message session render time/memory budget.
- **Confidence:** Confirmed by design; performance impact not measured.

### REL-11 · Low · RPC line-buffer limit is checked after splitting
- **Affected component:** runtime transport.
- **Location:** `src/runtime/rpc.ts:81-91`.
- **Root cause:** `remainder` can grow up to the limit before the check; the check runs per chunk.
- **Consequences:** bounded (4 MB) but later than ideal; a malicious peer can hold 4 MB.
- **Resolution:** check before appending and bound the decoder buffer.
- **Regression tests:** a peer that emits a 4 MB+ line closes with a clear error.
- **Confidence:** Confirmed.

### REL-12 · Low · Result event is emitted even on failure with an undefined stop reason
- **Affected component:** external runs.
- **Location:** `src/desktop/external-runs.ts:144`.
- **Root cause:** the finally always sends `stopReason: completed ? "complete" : signal.aborted ? "aborted" : undefined`.
- **Consequences:** the renderer must infer failure from `finished.code`; typed failure is lost.
- **Resolution:** include the typed failure from URC-03.
- **Regression tests:** provider crash yields `stopReason: "failed"` with a message.
- **Confidence:** Confirmed.

### REL-13 · Medium · No pooling: each Codex model-list request spawns a CLI
- **Affected component:** runtime performance.
- **Location:** `src/runtime/codex.ts:42-48`; `src/desktop/server.ts:1027-1035`.
- **Root cause:** `models()` opens a new app-server, initializes, lists and stops.
- **Consequences:** latency and process churn; repeated picker opens are cached client-side only.
- **Resolution:** cache in the server keyed by project + CLI version; reuse a session where practical.
- **Regression tests:** second request served from cache; invalidation on CLI change.
- **Confidence:** Confirmed.

### REL-14 · Medium · Multiple concurrent agents are not supported
- **Affected component:** desktop server.
- **Location:** `src/desktop/server.ts` `active` singleton; session run leases.
- **Root cause:** one active run per desktop window, one run per session.
- **Consequences:** no parallel external or native runs in one window; multiple windows are possible but each holds a lease.
- **Resolution:** if parallelism is required, key active runs by session and rely on leases; the renderer already keys by response ID.
- **Regression tests:** two sessions run concurrently without cross-talk.
- **Confidence:** Confirmed by design.

## 3. Race conditions, unbounded buffers, leaks and deadlocks

| Class | Finding | Assessment |
|---|---|---|
| Race | REL-05 turn ID | Real, low probability |
| Race | REL-04 cancel vs transport error | Real, user-visible |
| Race | permission PATCH vs run lease | Fixed in 0.2.9 by awaiting the save |
| Unbounded buffer | RPC line 4 MB, MCP body 8 MB, provider stream 8 MiB, session 5 MB | Bounded |
| Unbounded buffer | Renderer draft/catalog maps, full message DOM | REL-09/10 |
| Leak | Vendor process after turn | Killed in finally; `finish()` bounded |
| Leak | Antigravity session not closed | Process exit; vendor daemon state may persist |
| Deadlock | File lock + run lease | No cycle observed; `withFileLock` has a 5 s timeout |
| Duplicate side effects | External prompt resend after disconnect | REL-02 |

## 4. First-token latency and response duration

- Native: measured in the loop (`durationMs`, `firstTokenMs`) and saved in run metadata; shown in the UI.
- External: measured in `external-runs.ts` from run start to the first text/reasoning delta and saved as `runDurationMs`/`firstTokenMs` on the meta event. The renderer displays the Codex/Antigravity result through the same `result` event.
- Missing: per-tool durations for external activity (the vendor events carry `durationMs` for Codex items but the adapter ignores it), and retry attempt timestamps.
