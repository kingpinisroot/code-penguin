# Turn limit and continuation contract

## Where "The run reached its model turn limit" comes from

The renderer shows this notice for `result.stopReason === "max-turns"`. Two sources produce that stop reason:

| Source | Limit | Kind |
| --- | --- | --- |
| Penguin (native runtime) | `maxTurns` model requests per run: `--max-turns`, `penguin.json` `maxTurns`, or desktop `defaults.maxTurns`. Default 50, allowed 1–500. | **Application safety bound** in `src/core/loop.ts`. Its only job is to stop runaway tool loops. |
| Antigravity runtime | ACP stop reason `max_turn_requests` | **Vendor (provider) limit**. Penguin cannot change it. |

Neither source is a model context limit. A context overflow is a provider
rejection of the request. It appears as a failed run with `limit.kind: "context"`
(see below).

## Behaviour at the native limit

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
| `{ kind: "turns", source: "provider", continuable: true }` | Antigravity `max_turn_requests` | Yes: `/continue` sends a follow-up |
| `{ kind: "output", source: "provider", continuable: true }` | Output truncated (`stopReason: "truncated"`) | Yes: `/continue` |
| `{ kind: "context", source: "provider", continuable: false }` | The provider rejected the request as too large for its context window (`stopReason: "failed"`, followed by `error`) | No. Compact (`/compact`), fork, or start a new chat first |

For native runs, the `result` event is the CLI's JSON result line. When it ends
at the limit it also carries `turnLimit`, and `finished.code` is 1 as before.
The saved run `meta` event records `stopReason` and, when relevant, `turnLimit`.

## Manual `/continue`

`/continue` (no arguments) in a chat whose last saved message is not an
assistant reply resumes from the saved history without adding a user message.
After a turn-limit stop, the last message is the "not run" tool result, so
`/continue` resumes directly. Each continuation is a new run with its own run
ID and the chat's normal turn IDs.
