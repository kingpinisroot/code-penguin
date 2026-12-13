# Run turns and queued guidance contract

This contract covers two things in the `/api/run` NDJSON stream and the saved transcript:

- **Conversation turns.** Stable IDs that group a user message with all the assistant work that follows it.
- **Guidance during runs.** For native Penguin, guidance is queued and delivered at the next model-turn boundary. For Codex, it is steered into the running turn.

The last section lists the renderer requirements for Astra. Stream envelopes stay `{ type, data, at }`. Everything here adds fields or events; nothing existing changes meaning.

Implementation:
- `src/core/guidance.ts`: the queue.
- `src/core/loop.ts`: delivery at boundaries.
- `src/cli.ts`: persistence.
- `src/desktop/runtime-chat.ts`: turn events.
- `src/desktop/chat.ts`: `turnId` in history replay.
- `src/desktop/server.ts`: API routes and `guidance` events.

## Identifiers

| ID | Format | Persisted | Meaning |
| --- | --- | --- | --- |
| run ID | UUID, `started.id` | no | One `/api/run` request. Used by `/api/stop`, `/api/steer` and `/api/steer/cancel`. |
| message ID | `${sessionId}:${eventIndex}` | yes | One committed message (`message.id`, timeline `id`). |
| **turn ID** | `${sessionId}:${userEventIndex}` | yes (derived) | The message ID of the user message that began the turn. This is either a prompt or delivered guidance. Live events and history replay produce the same value. If no user message precedes, for example in a handed-off segment, it is `${sessionId}:start`. |
| response ID | `${runId}:${modelTurn}` | no | One provider call within a run. A turn usually contains several. |
| tool call ID | provider call ID | yes | Equal across `tool_start.id`, the assistant message's `toolCalls[].id`, the tool message's `toolCallId` and `approval.callId`. |
| guidance ID | UUID | yes (`message.guidance.id`) | One guidance submission. |

**Rule:** group by `turnId`, never by `responseId`. A response ID changes after every tool round, and a turn ID changes only when a new user-authored message is committed.

## Stream events

New and extended events:

| Event | Data | Notes |
| --- | --- | --- |
| `started` | `+ guidance: { mode: "queued" \| "immediate" \| null; maxPending?: number }` | `queued` for native chat runs. `immediate` for Codex. `null` for regenerate runs, tool runs and runtimes without steering. |
| `turn_start` | `{ turnId, sessionId, userEventIndex: number \| null, cause: "prompt" \| "guidance" \| "continue" \| "regenerate" }` | Sent immediately before the user `message` that begins the turn. For continue and regenerate runs, which have no new user message, it is sent before the first `message_start` with the turn of the last user message. |
| `message` | `+ turnId`; user messages from guidance also have `guidance: { id }` | All roles. |
| `message_start` | `+ turnId` | `responseId` keeps its meaning. |
| `tool_start`, `tool_end`, `tool_error` | `+ turnId`, `+ display` | Native runs. `tool_error.details` is a typed browser failure (`BROWSER_AGENT_CONTRACT.md`). `display` is the compact row description (`TOOL_EVENTS_CONTRACT.md`). |
| `runtime_activity` | `+ turnId`, `+ id`, `+ display` | External runtimes. `id` matches an activity's start and completion. |
| `approval` | `+ callId` when the decision belongs to a tool call | Use it to mark that call as waiting for approval. |
| `guidance` | `GuidanceEvent`, see below | Native runs only. |
| `steer_ready` | `{ id, mode? }` | Native runs send `mode: "queued"` right after `started`. Codex sends `{ id }` once its turn can be steered. |
| `steer_closed` | `{ id }` | Guidance is no longer accepted. Native runs send it after the queue closes, before `finished`. |

`message_delta` and `message_reasoning` still carry only `responseId`. Map them to a turn through the preceding `message_start`.

### Guidance events

```ts
interface GuidanceEvent {
  id: string;                    // guidance ID
  status: "queued" | "delivered" | "cancelled" | "not_delivered";
  at: number;                    // epoch ms
  text?: string;                 // queued
  position?: number;             // queued: 1-based place among waiting items
  // delivered:
  turn?: number;                 // model turn within this run that first sees it
  responseId?: string;           // `${runId}:${turn}`: the continuation that answers it
  eventIndex?: number;           // the persisted user event
  messageId?: string;            // = the user message's id
  turnId?: string;               // = messageId; the turn this guidance begins
  // cancelled / not_delivered:
  reason?: "user" | "run_stopped" | "run_completed" | "max_turns" | "truncated" | "run_failed";
}
```

Every accepted submission gets exactly one `queued` event and exactly one terminal event:

| Terminal status | Reason | When |
| --- | --- | --- |
| `delivered` | | Committed to the conversation as a user message before a provider call. |
| `cancelled` | `user` | `POST /api/steer/cancel` while it was still waiting. |
| `cancelled` | `run_stopped` | The run was stopped. |
| `not_delivered` | `run_completed` | The run finished before a boundary could deliver it. For example, it arrived after the final answer was already complete. |
| `not_delivered` | `max_turns`, `truncated`, `run_failed` | The run ended on its turn limit, a truncated response or an error. |

Guidance is never silently dropped. Items still waiting when the run ends are reported, including any the loop had taken but not confirmed.

### Order around delivered guidance

```
guidance      { id: G, status: "queued", text, position: 1 }
… the provider call or tool that was running finishes untouched …
turn_start    { turnId: T, cause: "guidance", userEventIndex: 12 }
message       { role: "user", id: T, turnId: T, guidance: { id: G }, content: text }
guidance      { id: G, status: "delivered", eventIndex: 12, messageId: T, turnId: T, turn: 3, responseId: "R:3" }
message_start { responseId: "R:3", turnId: T }
message_delta / message_reasoning { responseId: "R:3" } …
message       { role: "assistant", responseId: "R:3", turnId: T }
tool_start    { id, name, args, turnId: T } …
```

When several items are delivered at the same boundary, each gets its own `turn_start` and user `message`, in submission order. They share one `responseId`. The continuation's `message_start.turnId` is the **last** item's turn, so earlier items' turns contain only their user message.

## Guidance API

`GET /api/runtimes` descriptors include `steering: boolean` and `steeringMode: "queued" | "immediate" | null`:

| Runtime | `steering` | `steeringMode` |
| --- | --- | --- |
| Penguin (native) | `true` | `queued` |
| Codex | `true` | `immediate` |
| Antigravity | `false` | `null` |

**`POST /api/steer`** `{ id: runId, text }`. `text` is trimmed and must be non-empty and at most 32 KiB.

| Runtime | 200 response |
| --- | --- |
| Native | `{ steered: true, delivery: "queued", guidanceId, position }` |
| Codex | `{ steered: true, delivery: "immediate" }` (unchanged behaviour: `turn/steer` on the active turn) |

Errors:

| Status | Code | Meaning |
| --- | --- | --- |
| 400 | `invalid_guidance` | Empty or too long. |
| 400 | `steering_unsupported` | The runtime or run takes no guidance. |
| 409 | `run_ended` | Not the active run, or the queue has closed. |
| 429 | `guidance_queue_full` | 5 items are already waiting. |

**`POST /api/steer/cancel`** `{ id: runId, guidanceId }` returns `{ cancelled: true, guidanceId }` while the item is waiting. Errors:

| Status | Code | Meaning |
| --- | --- | --- |
| 404 | `guidance_not_found` | No such guidance. |
| 409 | `guidance_delivering`, `guidance_delivered` | Too late; it reached the conversation. |
| 409 | `guidance_closed` | Already cancelled or reported. |
| 409 | `run_ended` | The run is over. |
| 400 | `steering_unsupported` | Not a native run; Codex steering cannot be cancelled. |

### Native semantics

- Guidance never changes an active provider request and never interrupts a running tool.
- It is delivered at the next safe boundary: before the next provider call, after all tool results of the current model turn.
- If the model finishes its answer while guidance is waiting, the loop runs one more model turn for it, unless the turn limit is reached (`not_delivered` / `max_turns`).
- Delivered guidance is persisted like any user message, with `guidance: { id }` on the session event. It is part of the history for later turns and keeps the normal user-message actions.
- Regenerated responses (`/api/sessions/:id/regenerate`) and `/api/tool(s)` runs take no guidance.

### Codex semantics

Codex steering is unchanged. Text goes to the vendor `turn/steer` RPC for the active turn. Penguin emits no `guidance` events for it and does not persist the text; the vendor thread owns it. External runtimes never get the native browser tools; see `BROWSER_AGENT_CONTRACT.md`.

## History replay

`GET /api/sessions/:id` `timeline` items now carry `turnId` (except system notices) and, for delivered guidance, `guidance: { id }`. These match the live events, so a reload regroups the transcript identically.

## Renderer requirements (Astra)

The backend contract above is final for this slice. The renderer was not changed. It currently shows the generic notice "Guidance sent to the running turn." and renders delivered guidance as a plain user message.

1. **Turns.** Build the conversation as a list of turns keyed by `turnId`:
   - live: `turn_start` opens one; `message.turnId`, `message_start.turnId` and `tool_*.turnId` attach content to it;
   - history: timeline items have `turnId`.

   A turn shows the user-authored message first, then one assistant block.
2. **One assistant header per turn.** Show the assistant/provider/model header once per turn, at the start of its assistant block. Take the model label from `model_usage` or the assistant message's `responseModel`; if the model changes inside a turn, update the header in place. Put all of the turn's content under that header, in arrival order:
   - reasoning (`message_reasoning`);
   - intermediate assistant text;
   - every tool call, including Bash and browser calls;
   - approvals;
   - the final answer.

   Do not start a header for a new `responseId`, a tool call, a reasoning block, `run_status` or other progress events.
3. **New header only after a user-authored message.** That is a prompt or delivered guidance (`turn_start.cause` `prompt` or `guidance`). Continue and regenerate runs (`cause` `continue` or `regenerate`) extend the existing turn's assistant block.
4. **Bash inline.** Render each `bash` call (`tool_start.name === "bash"`, `args.command`) as one row in the turn:
   - status running from `tool_start`;
   - "waiting for approval" while an `approval` with the same `callId` is open;
   - done from `tool_end`, with `result.exitCode` (non-zero shown as failed, 124 timed out, 130 stopped);
   - failed from `tool_error`;
   - stopped if the run finishes with `stopped: true` before `tool_end`.

   Keep the row visible and compact while running. Put `result.stdout` / `result.stderr` in a collapsed-by-default section. Other tools follow the same row pattern. Browser failures can show `tool_error.details.outcome`, for example `connection_refused`.
   Prefer each event's `display` (`TOOL_EVENTS_CONTRACT.md`): it carries the command once, the status, the exit code and the separate streams, without the raw argument and enforcement JSON.
5. **Guidance.**
   - Show submitted guidance immediately as a pending user message in the current turn's composer area. Key it by `guidanceId` from the `/api/steer` response or the `queued` event, with a Cancel action calling `/api/steer/cancel`.
   - On `delivered`, replace the pending item with the committed user `message` (`message.guidance.id` matches); a new turn begins there (rule 3).
   - On `cancelled` or `not_delivered`, keep the text visible with its reason ("cancelled", "run ended before it was delivered", …) and offer to send it as a normal message. Never discard it silently.
   - Use `steeringMode` / `started.guidance.mode` for wording: "Queued for the next step" (queued) vs "Sent to the running turn" (immediate).
6. **Streaming.** `message_delta` and `message_reasoning` reach their turn through `responseId → message_start.turnId`. Assistant messages without tool calls stay in the same block.
7. Tests should cover:
   - one header per turn across several tool rounds;
   - a guidance-started turn;
   - a Bash row through running, approval, done and failed;
   - collapsed output;
   - a not-delivered guidance state;
   - reload producing the same grouping from `timeline.turnId`.
