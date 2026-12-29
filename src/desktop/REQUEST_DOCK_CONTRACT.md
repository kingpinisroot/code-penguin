# Request dock, approval inbox and remembered approvals

The request dock is the one place above the composer where a chat asks its user
for something. The approval inbox lists what waits in every chat of the window.
This file covers their state and the server routes behind them. Markup, styles
and focus belong to the renderer modules that draw them.

| Part | Module |
| --- | --- |
| Dock state, order and outcomes | `src/desktop/request-dock-state.ts` |
| Dock of a chat view, client for remembered approvals | `src/desktop/run-cockpit-dock.ts` |
| Inbox entries | `src/desktop/approval-inbox-model.ts` |
| Skip, Next and the remembered approvals of one run | `src/desktop/approval-inbox-nav.ts` |
| Setup steps | `src/desktop/setup-dock-state.ts` |
| Lanes and `canReply` | `src/desktop/run-lanes-state.ts` |
| Sandbox label and "Needs you" | `src/desktop/sandbox-status.ts` |
| Remembered approvals of a run | `src/desktop/approval-run-cache.ts` |
| Their routes | `src/desktop/approval-cache-api.ts` |

The state modules hold no DOM and make no requests. The events and approval
routes themselves are in `CONCURRENT_RUNS_CONTRACT.md`.

## Request dock

Every chat view has its own dock, `dockOf(view)`. It is created on first use.
The run cockpit fills it from the view's own event stream, so requests of one
chat never appear in the dock of another.

### Items and order

| Order | `kind` | `blocking` | Source |
| --- | --- | --- | --- |
| 1 | `approval`, `questions`, `secrets`, `elicitation`, `permission` | yes | `approval` events of the run, oldest `createdAt` first |
| 2 | `turn-limit`, `paused`, `loop-guard` | no | How the last run ended |
| 3 | `trust` | no | `setTrust` |
| 4 | `setup` | no | `setSetup` |

`snapshot()` returns `{ owner, active, activeSince, waiting, blocking }`. Show
`active` and only count `waiting`. The snapshot keeps its identity until
something changes. `subscribe(listener)` calls back after each change and
returns how to stop.

- A blocking request that is `active` stays active until it is closed. A new or
  older request goes behind it. A request replaces a non-blocking item at once.
- `activeSince` is when the active item took its place. Ignore clicks and
  shortcuts on a decision for the first 500 ms, so a click meant for the
  previous item cannot decide the new one.
- `turn-limit` means the limit on turns. Output and context limits stay in the
  run note, which offers their own remedies (`TURN_LIMIT_CONTRACT.md`).

### Life of a request

```text
open ──setPhase──> deciding ──setPhase (sending failed)──> open
 │                    │
 ├──setPhase──> expired (stays expired)
 │                    │
 └──close / retain / endRun / bindRun──> resolved record
```

| Call | Effect |
| --- | --- |
| `open(request)` | False for a request of another run, a known one or one already closed. A copy sent again is redacted, so it never replaces the first one; only its `batchIndex` and `batchCount` are taken over. |
| `setPhase(id, phase)` | `deciding` while `POST /api/approval` is on its way, back to `open` if that fails, `expired` once `expiresAt` has passed. |
| `close(closed)` | Takes the `approval_closed` event. Repeating it returns the same record and notifies nobody. |
| `retain(openIds)` | After a gap in the stream: withdraws what `GET /api/approvals` no longer lists. |
| `endRun()`, `bindRun(id)` | Withdraws what is still open. `bindRun` also removes the continuation. |

`setPhase("deciding")` is display state. Only `approval_closed` closes a
request, never the response to a click.

### Outcomes

| `outcome` | Meaning |
| --- | --- |
| `allowed`, `allowed-run` | Allowed once, or for the rest of the run |
| `answered`, `declined` | Questions, secrets or an MCP form with or without an answer |
| `denied` | Denied by the user; `instruction` holds what the user wrote instead |
| `expired` | No answer within the time limit |
| `cancelled` | The run or the helper that asked was over first |
| `withdrawn` | Gone, and this window did not learn why |

`withdrawn` is a guess. The real outcome replaces it when it arrives, and a
request that the server offers again opens again. No other outcome changes.

`resolvedFor({ turnId?, callId? })` returns the closed requests of a turn or a
tool call, for the transcript. Pass both for a tool row, since runtimes may use
a call ID again in another turn. A dock remembers its last 200 closed requests
in memory. They are not saved with the chat.

### What the renderer adds

The cockpit feeds requests, outcomes, continuations and the owner. The parts
that draw the dock do the rest:

- call `setPhase` around a decision and when the time is up;
- call `setTrust({ projectId, state })`: `review` when changed project settings
  block the next run, `untrusted` when they are only left out;
- call `setSetup({ needs })` while no message can be sent;
- subscribe to the shown view's dock and drop the subscription when the view
  changes;
- with several chats side by side, check `canReply` right before a decision is
  sent (`CONCURRENT_RUNS_CONTRACT.md`, "Replies").

`setupDockOf(input)` gives the value for `setSetup`, and `setupProgress(input)`
the step of three (project, provider, runtime). These steps are not the five of
the "Getting started" checklist. Read the item with `setupItem(snapshot)`: in an
untrusted project it is in `waiting`, because trust comes first.

`continuation.actions` lists what to offer, the main action first: `continue`,
`instruct` (continue with a message) and `settings` (the turn limit). `settings`
is missing when the runtime set the limit.

## Approval inbox

`inboxEntries(input)` combines `approvals` of `GET /api/approvals` with the chat
list. Requests come first, the oldest on top because it expires first. Chats to
continue follow, the latest on top. Archived chats and chats with an active run
have no continuation. `outcomes` (what this window saw) counts more than
`runEnd` of a chat list that was loaded earlier.

- `ownerLabel` is `Current chat` or `Other chat`. A new chat without an ID is
  recognised by `current.runId`.
- `canDecideHere` is false for a request with the risk signal `hidden-content`.
  Every listed copy hides part of the command, so the inbox may only deny it or
  open the chat. It is also false for a continuation.
- `jump` has the fields of `focusRun`. It is null while a new chat has no ID.

### Skip and Next

`createInboxNav()` walks through the entries of all chats, one at a time.
**Neither step sends anything to the server or decides a request.** A skipped
request stays open and still expires at its time limit.

| Call | Effect |
| --- | --- |
| `next()` | Moves the cursor to the next entry, from the last one back to the first |
| `skip()` | Puts the current entry last in this window's order and moves to the next one. Entries that arrive later come before it. |
| `sync(entries)` | Takes a new list. The cursor stays on its entry (`key`). Once that is gone, it moves to the one that came after it. |

`position.index` counts from 0 and is -1 when the inbox is empty. Before a
decision, check that `current` is still the entry the button was drawn for,
since `sync` can move the cursor.

`sessionNeedsAttention` applies the same rule to one chat for "Needs you":
an open request, otherwise a last run that stopped at its turn limit, was paused
or was stopped for repeating itself. Other failures keep their own mark.

## Remembered approvals

"Allow for this run" is kept in memory by the run (`slot.approvalCache`), at most
256 entries. It ends with the run. An entry allows only the same command with
the same folder and network, the same files with the same options, the same
arguments, or the same web origin (`match`), and only for the same agent
(`caller`: the lead, a delegate or a subagent).

| Route | Behaviour |
| --- | --- |
| `GET /api/approvals/cache?runId=&sessionId=&projectId=` | `{ entries, now }`, oldest first. All filters are optional and combine. |
| `POST /api/approvals/cache/clear { scope, id }` | `{ cleared, entries }`. `entries` are the ones left in all runs. `scope` is `entry`, `run`, `session`, `project` or `all`; every scope but `all` needs `id`. |

An entry is `{ id, label, tool, caller, match, uses, createdAt, lastUsedAt,
runId, sessionId, projectId, title }`. `uses` counts the requests it answered
after the user allowed it.

Errors are 400 `invalid_scope` for a missing or unknown scope and 400
`invalid_scope_id` (`details: { scope }`) for a missing ID. Clearing never falls
back to a wider scope. A run that has ended remembers nothing, so naming one
returns `cleared: 0`.

The inbox shows and clears one run at a time. `clearTarget` builds `{ scope:
"run" | "entry", id }` and has no form for `all`. `clear` answers with the
entries left in all runs, so pass its result through `cacheRows(entries, runId)`
as well before showing it.

Clearing applies to later requests. It does not stop an action that is already
running. `approvalCacheClient(request)` wraps both routes for the renderer.

## Sandbox label

`resolveSandboxStatus(input)` reads structured state, never labels.

| `mode` | `label` | When |
| --- | --- | --- |
| `sandboxed` | Sandboxed | Penguin's agent with workspace writes |
| `read-only` | Read only | Penguin's agent without writes |
| `vendor` | Runtime sandbox | An external runtime applies the limits itself |
| `off` | No sandbox | Full access, whichever runtime |

An active run keeps the policy it started with, so pass `run` (`view.runPolicy`)
while one is active. `source` says whether the status is that of the run or of
the next message. The result is null when the state does not say. Show no
protection then. `available: false` means the OS sandbox is missing or
incomplete here, and shell commands are refused.

## Branch of a project

The sidebar can read the branch from `GET /api/git/status?projectId=<id>`. There
is no branch in bootstrap.

The route is safe for a project whose folder is not trusted. It has no trust
gate because it runs Git without the repository's or the user's configuration:
no hooks, filters, file system monitor or external diff
(`src/desktop/git-read.ts`, covered by `test/desktop/workbench-review.test.mjs`).

- `branch` is null outside a repository. Otherwise show
  `branch.head ?? branch.oid?.slice(0, 12)`; `head` is null when detached.
- Use `sendRequest` for the project's own folder. `request` adds the open chat's
  `session`, which selects that chat's worktree and its branch.
- Skip projects with `workspace: null`. The server would answer for its own
  starting folder.
- The route reads the whole status and line counts. Read it once when a project
  becomes visible or active and after Git actions. Do not poll it.

## Safety rules

1. Only the user's answer allows anything. `by` is `user` for every request that
   was allowed. No route adds a remembered approval.
2. A stopped run, an ended run and a helper that is being stopped are refused
   before the remembered approvals are read.
3. A remembered approval cannot replace a check of the permission engine.
   Requests that always ask, permission grants, questions and MCP forms are
   never remembered.
4. The cache key never leaves the server process. An entry's `id` is random.
   Labels are redacted again on every read, because a run can learn a secret
   later.
5. `approval_closed` names a request without its arguments, answers or secrets.
   So does `ResolvedRequestRecord`. `item.request` may hold original arguments:
   draw them in the card, but do not log, store or copy them elsewhere.
6. The dock and the inbox decide nothing. `POST /api/approval` checks the run,
   the ID and the time limit again.
