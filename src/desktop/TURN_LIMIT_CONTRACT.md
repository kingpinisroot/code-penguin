# Turn limit and continuation contract

## Where "The run reached its model turn limit" comes from

The renderer shows this notice for `result.stopReason === "max-turns"`. These sources produce that stop reason:

| Source | Limit | Kind |
| --- | --- | --- |
| Penguin (native runtime) | Optional `maxTurns` model requests per run: `--max-turns`, `penguin.json` `maxTurns`, or desktop `defaults.maxTurns`. **Unlimited by default**; an explicit limit is 1–500. | **Opt-in application safety bound** in `src/core/loop.ts`. Its only job is to stop runaway tool loops. |
| Antigravity runtime | ACP stop reason `max_turn_requests` | **Vendor (provider) limit**. Penguin cannot change it. |
| Claude Code runtime | Result `error_max_turns` | **Vendor (provider) limit**. Penguin cannot change it. |

The notice names the runtime whose run hit the limit, not the one selected now.
None of these is a model context limit. A context overflow is a provider
rejection of the request. It appears as a failed run with `limit.kind: "context"`
(see below).

## Default: no native limit

Unless a limit is configured, a native run has no artificial turn limit. It
runs until the model gives a final answer, the response is truncated, an error
occurs or the run is stopped (abort signal). It never ends with
`stopReason: "max-turns"`, emits no `turn_limit` events, and its result reports
`turnLimit: { segmentTurns: 0, maxTurns: 0, autoContinued: 0, … reached: false }`
(`0` means "no limit"). `autoContinue` has no effect without a limit.

A limit applies only when one of these sets it, the first one present winning:

- a per-run `options: { "max-turns": "n" }` on `POST /api/run`,
- desktop `defaults.maxTurns` (a string; empty means unset),
- `--max-turns <n>` on the CLI (1–500),
- `"maxTurns": n` in `penguin.json` (1–500).

`bootstrap.defaults.maxTurns` is the saved desktop value, else the configured
`penguin.json` value, else `""` (unlimited). The desktop omits `--max-turns`
when the value is empty. Helper agents keep their own bounded budgets
(built-in helpers, the orchestrator and reviews set explicit limits; the
`task` tool caps a helper at 20 turns).

## Behaviour at a configured native limit

The limit is checked after the model has proposed tool calls and before they
run. That point is a safe boundary: no provider call or tool is in progress.

- **Without automatic continuation** (the default), the run stops with `stopReason: "max-turns"`. Each proposed call is saved with a definite result: `{"error":"not run: …","notRun":true,"reason":"turn_limit",…}`. The transcript stays well-formed, and a later `/continue` never treats the calls as "interrupted, may have run". The model can issue them again.
- **With automatic continuation** (`autoContinue = n`, 0–10, default 0), the run may continue up to `n` times. Each continuation grants another `maxTurns` turns, so the total limit is `maxTurns × (n + 1)`. The proposed calls then run exactly once, normally, with the usual permission checks and approvals. Turn numbers keep counting in the same run, so `responseId = <runId>:<turn>` stays unique. A cancelled run never continues.

Configure it with:
- `--auto-continue <n>` on the CLI,
- `"autoContinue": n` in `penguin.json`,
- desktop `PUT /api/preferences { kind: "defaults", …, autoContinue: "n" }` (a string, like `maxTurns`; omit it to keep the saved value), shown in `bootstrap.defaults.autoContinue`,
- a per-run `options: { "max-turns": "n", "auto-continue": "n" }` on `POST /api/run`.

## Stream events

`turn_limit` (native runs):

```json
{ "action": "continued", "turns": 50, "maxTurns": 100, "segmentTurns": 50, "autoContinued": 1, "autoContinueLimit": 2 }
{ "action": "stopped", "turns": 100, "maxTurns": 100, "segmentTurns": 50, "autoContinued": 1, "autoContinueLimit": 1, "skippedToolCalls": 1 }
```

`result` carries a typed `limit` when a limit ended the run:

| `limit` | When | Continue? |
| --- | --- | --- |
| `{ kind: "turns", source: "application", continuable: true, turns, maxTurns, segmentTurns, autoContinued, autoContinueLimit, skippedToolCalls }` | Penguin's safety bound | Yes: `/continue` |
| `{ kind: "turns", source: "provider", continuable: true }` | Antigravity `max_turn_requests`, Claude Code `error_max_turns` | Yes: `/continue` sends a follow-up |
| `{ kind: "output", source: "provider", continuable: true }` | Output truncated (`stopReason: "truncated"`) | Yes: `/continue` |
| `{ kind: "context", source: "provider", continuable: false }` | The provider rejected the request as too large for its context window (`stopReason: "failed"`, followed by `error`) | No. Compact (`/compact`), fork, or start a new chat first |

For native runs, the `result` event is the CLI's JSON result line. When it ends
at the limit it also carries `turnLimit`, and `finished.code` is 1 as before.
The saved run `meta` event records `stopReason` and, when relevant, `turnLimit`.

## How a run ended

`src/sessions/run-end.ts` holds the one `RunEnd` record, its writer, its reader
and its text. Terminal, server and window use it, for native and external runs.

| `state` | Meaning | Sidebar |
| --- | --- | --- |
| `completed` | Final answer | – |
| `paused` | Safe pause, with `turns` | – |
| `cancelled` | The user stopped it | – |
| `failed` | `reason`: `turns`, `output`, `context`, `loop-guard` or `error`. The first three carry their `limit`. `error` holds the words of the provider or runtime, without response bodies, redacted and at most 500 characters long | Error mark |
| `interrupted` | The run started, recorded no end, and no living process holds the chat's run lease. Found when a chat is read, never saved | Error mark |

When a request to the model provider ended a native run, `failure` names the
cause. The card and the stream's `error` event say it in one sentence, any other
error keeps its own words. External runtimes have no `failure`: their messages
stay, with the sign-in command where one fits.

| `failure.kind` | From | Card |
| --- | --- | --- |
| `key`, `access` | 401 or a refused key; 403 | Button to **Models & Providers** |
| `credit` | 402, or a quota or balance code with another status | No credit left |
| `rate` | 429 | Rate limit, with `retryAt` (ISO) when the provider sent a reset time |
| `unavailable` | 408, 5xx, overload | Try again later |
| `network` | No connection, a broken stream, a timeout | Could not be reached |

What the chat file holds:

- `runStart: { sessionId }` on the event that starts a run: the user message, or a `meta` event when a run continues without one. A fork copies the mark with the ID of its parent, so it does not count there. An undone message takes its mark with it.
- `runEnd` on the `meta` event that ends it, next to the older fields `runtimeState`, `stopReason` and `turnLimit`. Older versions read only those. When an external lead may not start again for its background results, the failed `runEnd` stands next to `runtimeState: "completed"`: the runtime's own thread did end its last turn.
- `lastRun: { messageCount, end }` in the header, for the chat list. `end: null` means a run is open. The record is ignored when its `messageCount` differs from the header's, because an older version has continued the chat.

Chats without these fields keep the end that `runtimeState` and `stopReason`
tell. They get no mark in the sidebar, and a native chat that shows no recorded
start is never called interrupted.

`runEnd` is part of a chat (`GET /api/sessions/:id`) and of the items of
`GET /api/threads` (`state` and `reason` only). It is missing while the run
works, here or in another process.

## Manual `/continue`

`/continue` (no arguments) in a chat whose last saved message is not an
assistant reply resumes from the saved history without adding a user message.
After a turn-limit stop, the last message is the "not run" tool result, so
`/continue` resumes directly. Each continuation is a new run with its own run
ID and the chat's normal turn IDs.

## Desktop pause and resume

The desktop shows **Safe pause** only for a run with `canPause`. The control
sends `POST /api/pause` with that run's `id`. It stays disabled as **Pausing…**
while the current step finishes. **Stop** remains available for cancellation.
After a reload, `GET /api/runs` supplies both `canPause` and `pauseRequested`.

The strip shows the model, reasoning choice, elapsed time and latest
`turn_progress.turn`. It adds the turn budget only when `turn_limit.maxTurns`
is positive. It also shows automatic continuations and the latest recovery
notice. These values belong to the running conversation.

`run_paused` reports completed turns and the number of unstarted actions
skipped. A paused result or `finished.paused` exposes **Resume** after the
run ends. The user can change reasoning for the chat and optionally enter
a new instruction. Resume submits that instruction or `/continue` through
the normal chat flow, preserving draft checks and permissions. A
`loop-guard` result explains the repeated tool errors and offers **Continue**.
