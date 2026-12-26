# Concurrent conversations contract

A desktop window can run several normal conversations at the same time. Each
conversation has its own transcript, run ID, cancellation, status, guidance
queue, approvals and provider/model selection. Sidechat is a separate feature
(`SIDECHAT_CONTRACT.md`) and does not count toward the limits below.

Implementation: `src/desktop/run-registry.ts` (registry and limits) and
`src/desktop/runs-api.ts` and `src/desktop/server.ts` (routes and wiring). Tests: `test/desktop/concurrent-runs.test.mjs`
and `test/desktop/run-registry.test.mjs`.

## Limits

| Limit | Value | Error |
| --- | --- | --- |
| Runs per window (chat, tool, review and runtime-switch runs) | 3 (`RUN_LIMITS.perWindow`; `startDesktop({ runLimit })` accepts 1–8) | 429 `run_limit`, `details: { limit, active }` |
| Runs per conversation | 1 | 409 `session_busy`, `details: { runId }` when this window holds it |
| Same `clientRequestId` while the run is active, and for 10 minutes after | — | 409 `duplicate_request`, `details: { runId, active }` |
| Invalid `clientRequestId` (1–128 of `A–Z a–z 0–9 . _ : -`) | — | 400 `invalid_request_id` |

Another window or process that holds a conversation's run lease also produces
409 `session_busy`, without `details`. A short exclusive operation, such as a
deletion or a configuration write, returns 409 `busy`; retry after it finishes.

The error body is `{ error, code, details? }`.

## Starting a run

`POST /api/run` (and `/api/sessions/:id/regenerate`, `/api/tool`, `/api/tools`) accepts
an optional `clientRequestId`. Generate one per user submission, for example a
UUID, and resend the same value when retrying a submission whose response was lost.
A 409 `duplicate_request` names the run that already accepted it.

`Ctrl+N` is `POST /api/sessions`. It is allowed while runs are active and only
waits for an exclusive operation (409 `busy`). The new chat has no run until
you send to it.

## Identifying events

Each run streams on its own HTTP response, so a stream belongs to exactly one
run. Every NDJSON line is `{ type, data, at }`. Key events by run and conversation:

| Event | Fields |
| --- | --- |
| `started` | `id` (run ID), `sessionId` (`null` for a new chat until `session`), `projectId`, `kind` (`chat`/`tool`), plus the existing `runtime`, `permissionPreset`, `policy`, `browser`, `guidance`, and `startedAt` (ms, the same value as in `GET /api/runs`) |
| `session` | The conversation ID (string). From here on the run belongs to that chat. |
| `message_start`, `message`, `message_delta` | `responseId = <runId>:<turn>` and `turnId = <sessionId>:<userEventIndex>`, unchanged |
| `approval` | `id` (approval ID), `runId`, `sessionId`, `projectId`, `kind` (`tool`/`input`/`elicitation`/`permission`), `turnId`, `title` (the chat, redacted), `summary`, `createdAt`, `expiresAt`, plus the request. `form` is `questions` or `secrets` for Penguin's own forms |
| `approval_closed` | See [Closed requests](#closed-requests) |
| `guidance`, `steer_ready`, `steer_closed`, `turn_limit`, `result`, `error`, `finished` | Scoped by the stream they arrive on |

Keep a map `runId → { sessionId, stream state }` and route each event by its
stream. Never apply an event to "the active chat" by position.

### Closed requests

`approval_closed` is sent once per request:

| Field | Value |
| --- | --- |
| `id`, `allow` | The request and whether it was allowed |
| `by` | `user`, `expired` (time limit), `aborted` (the run was stopped), `run_ended` or `subagent_stopped`. Only `user` can allow. |
| `remembered` | "Allow for this run" was chosen and applies |
| `kind`, `form?`, `tool`, `summary` | What was asked, redacted, for a client that never saw the request |
| `callId?`, `turnId?`, `requester?`, `subagentId?` | Where it belongs in the conversation |
| `decidedAt` | ms |
| `instruction?` | What the user wrote with a denial, redacted |
| `reason?` | `expired` or `aborted`, the older form of `by` for these two |

The event never has the arguments, answers, secrets or a cache key.

## Controls are per run

| Route | Behaviour |
| --- | --- |
| `POST /api/stop { id }` | Aborts exactly that run. Returns `{ stopping: true, id, sessionId }`. Ended or unknown: 409 `run_ended`. |
| `POST /api/subagent/stop { id, subagentId }` | Aborts one helper of that run; the run continues. Returns `{ stopping: true, id, subagentId }`. 409 `run_ended`, `subagent_ended` or `subagent_not_stoppable` (a helper inside an external runtime). See ACTIVITY_CONTRACT.md. |
| `POST /api/steer { id, text }` | Guidance or steering for that run only. Other runs never see it. Ended: 409 `run_ended`. |
| `POST /api/steer/cancel { id, guidanceId }` | As before, scoped to that run. |
| `POST /api/approval { id, allow, runId? }` | Approval IDs are unique across runs. If `runId` is sent and does not own the approval, the response is 409 `approval_expired`. |
| `GET /api/approvals/cache`, `POST /api/approvals/cache/clear { scope, id }` | Lists what active runs may do without asking again, and takes it back. See `REQUEST_DOCK_CONTRACT.md`. |
| `GET /api/runs` | `{ limit, runs: [{ id, kind, sessionId, projectId, startedAt, steering, pendingApprovals, subagents? }] }`. `subagents` lists the working helpers. Use it after a renderer reload to reattach state. |

## What waits for what

| Operation | Waits for |
| --- | --- |
| Runs, regenerate, model/permission/reasoning changes, variants, fork/edit, attachments, native `/commands`, runtime switch, thread revert/inject/compact/archive/delete, session delete | Only that conversation's run (409 `session_busy`) |
| Rename, pin, tags, read state, export, previews | Nothing; these are safe during a run |
| New chat, new project, project switch | Only an exclusive operation (409 `busy`) |
| Configuration: runtime settings, preferences, MCP servers, hooks, plugins, skills, capability toggles, project sources, memory notes, folder trust | Only an exclusive operation (409 `busy`). Changes apply to the next run; see below |
| Rename a project | Only an exclusive operation |
| Change a project's folder, remove a project | That project's own runs (409 `busy`, `details: { runs }`) |
| Uninstall a plugin | Runs that loaded it (409 `plugin_in_use`, `details: { runs }`). Disabling it is always possible |

### Configuration during a run

A run captures its configuration, enabled capabilities, plugins and permission policy when it starts. Delegates and MCP servers that start later in the run use the same captured choices. A change saved meanwhile never reaches an active run.

### Delegates of a run

`agent.maxConcurrentDelegates` (whole number 1 to 4, default 4; `GET` and `PATCH /api/runtime/settings`) limits how many `delegate_task` calls of one run work at once, Penguin and external targets together. Further calls wait first come, first served, at most 16 per run; the next one is an error. A waiting call reports `agent_started` with `status: "queued"`, then `agent_status` with `status: "running"` when it starts. It can be stopped while it waits. Stopping the run, or disconnecting the MCP client that made the call, removes it from the queue. A Penguin lead runs adjacent `delegate_task` calls of one response together up to the same limit; all its other tools run one by one.

### Background delegates

In chat runs `delegate_task` runs in the background unless the call passes `mode: "wait"`. Regenerating an answer has no later turn to receive results in, so there every call waits. The call returns `{ taskId, name, status: "queued" | "running", runtime, runtimeLabel, model, provider, next }` as soon as the helper is announced with `agent_started` (which then has `background: true`). A target that cannot be resolved still fails at once. The helper keeps the run's policy, approvals, sandbox and secrets, and it is the same kind of helper as a waited one: the same slots, queue, events, transcript and Stop.

- **Delivery.** A finished result is delivered once, as a message from Code Penguin (`backgroundResultsMessage`). A Penguin lead receives it at the next model-turn boundary, like guidance. An external lead receives it in a new turn of the same vendor thread after its turn ends. The saved user event carries `background: { taskIds }`, and the stream sends `background { action: "delivered", taskIds }`. `task_status` with a `taskId` returns a finished result and counts as its delivery; the helper row then takes its outcome from that tool result. One delivery carries at most about 48,000 characters of helper output (always at least one result); further results follow in the next turn.
- **Waiting.** When the lead ends its turn while background tasks work, the run stays active and sends `background { action: "waiting", running }`; the cockpit phase is `delegating`. A Penguin lead also takes queued guidance while it waits. An external lead gets at most 8 such turns per run.
- **Ending.** Stop, a pause, a failure or the end of the run stops background tasks that still work, as for waited helpers. A pause while the run waits for them ends it as paused (`run_paused`). A task stopped with `task_cancel` is not delivered, and the run no longer waits for it.
- **Tools.** `task_status` (optional `taskId`; without one it lists the run's background tasks) and `task_cancel` (`taskId`) are offered beside `delegate_task` to every runtime. Neither starts or resumes work.

Successful configuration writes add two fields to their response:

```ts
{ appliesFrom: "next_run", activeRuns: number }   // activeRuns: runs that keep the earlier configuration
```

Show "Applies to the next run" when `activeRuns > 0`. Appearance, composer and desktop notification preferences, project names and memory notes omit the fields: they take effect at once. Memory notes are data that a run reads when it needs them, so a running agent can see an edit. Stored credentials are read when a connection opens.

`PUT /api/preferences` with `kind: "notifications"` replaces the global
`notifyApprovals`, `notifyFinishedRuns` and `approvalSound` booleans in
`bootstrap.defaults`. Omitted fields default to true. Non-boolean inputs
return 400. Only an explicit false in the profile disables a choice.
The server reads these settings when each notification is due, including
during runs that started before the change.

The running conversation itself stays protected: its model, reasoning effort, permission preset, attachments, history and deletion return 409 `session_busy`.

## Cleanup

- **Stop**: only the named run ends. Its open approvals are denied, its browser binding and lease are released, and its stream ends with `finished { stopped: true }`.
- **Failure**: only the failing run ends, with `error` and `finished { code ≠ 0, end }`. `end` is the recorded `RunEnd` (see `TURN_LIMIT_CONTRACT.md`), which the chat returns again when it is reopened. The conversation is free again at once.
- **Crash**: a run whose process died leaves its start in the chat but no end. Once no living process holds the lease, the chat is `interrupted`.
- **Chat deletion**: `DELETE /api/threads/:id?stopRun=true` stops only the runs holding the deleted chats and waits for them; other runs continue. Without `stopRun`, a running chat returns 409 `session_busy`.
- **Project switch**: runs continue with the project they started in. Their transcripts, leases and workspace do not change. The workbench browser refuses screenshots for a run whose project is no longer shown, and the preview server follows the shown project.
- **Shutdown**: closing the desktop server aborts every run. Each run writes its final events and releases its lease.

## Isolation guarantees

- A run holds the cross-process lease of its conversation for its whole lifetime, and transcript writes go through that conversation's locked writer.
- Approvals, guidance queues and steering handlers are stored per run.
- What the user allowed for the rest of a run ("Allow for this run") is kept in memory by that run and forgotten when it ends. No other run, chat or later run reads it. A run that is stopped, and a helper that is being stopped, are refused even if the action was remembered.
- Each concurrent native run gets its own workbench browser slot (`BrowserPool`, see `BROWSER_AGENT_CONTRACT.md`, "Concurrent browser sessions"): the first uses the primary slot, the others get `run:<runId>` slots that act in the background. Only when all 8 slots belong to running conversations does a run get `started.browser = { available: false, reason: "Another conversation is using the workbench browser…" }` and no browser tools. A non-pooled browser host keeps the old rule: the first native run that receives it keeps it until it ends.
- Shared local MCP servers for an external runtime (`src/desktop/stdio-mcp-proxy.ts`) are per run: each run, and each delegate of a run, starts its own server processes behind its own proxy slots and tokens, and stops them when it ends.
- Each run keeps its own permission preset, sandbox and approval flow. Concurrency changes none of them.
