# Sidechat contract (version 1)

A sidechat is a separate, text-only conversation attached to an existing chat. The user can ask it about the chat, for example "what is the agent doing?", while the chat's main run keeps going. It answers from a bounded snapshot of the chat and its own earlier messages.

## Renderer navigation

Side Chat is the `sidechat` leaf of Tools. Its tab, the Chat Details section and the command palette open the same conversation. Switching to Git or suspending Tools in Settings keeps the conversation and draft alive. Hiding the panel does not stop a running reply. On return, readers who scrolled up retain their position and readers at the end follow the latest reply.

Implementation:
- `src/desktop/sidechat.ts`: limits, snapshot, store, run manager and model call.
- `src/desktop/sidechat-api.ts`: routes.
- `src/desktop/server.ts` and `src/desktop/sessions-api.ts`: model selection, wiring, deletion and shutdown.

Tests: `test/desktop/sidechat.test.mjs` and `test/desktop/sidechat-run.test.mjs`.

## Guarantees

- **Independent of the main run.** Sidechat routes never take a run slot or count toward the window's concurrent-run limit, and never take the chat's run lease or its approval and guidance state. Sending, streaming or stopping a sidechat message never steers, cancels, pauses or extends the main run. A sidechat works whether or not a main run is active, and the main run works whether or not a sidechat is.
- **Separate record.** Nothing is written to the chat transcript, its header, its title or its read/unread state. Sidechat history is persisted in `<penguinHome>/sidechats/<sessionId>.json` (owner-only `0600`, atomic writes), bounded as described under Limits. It is never mixed into the transcript or the session payload.
- **Text only.** The model request has no tools. Tool calls in the answer are ignored. The sidechat cannot read files, run commands, use MCP, control the browser or read attachments: attachments appear in the snapshot by name only. Any future tool access needs its own design and contract version.
- **Deliberate model.** The sidechat uses the chat's selected provider and model, or the `provider`/`model` given with the message, validated like a composer selection. It resolves exactly that model, with no fallback route, so another provider never answers silently. The model is reported in `sidechat_started` and on the stored answer, together with the model id the provider reported (`responseModel`).
- **Redaction.** Snapshot text, answers and errors pass through the same secret redaction as transcripts (`redactSecretsInString`, plus streaming redaction for partial answers). Transcript events were already redacted when they were saved. Reasoning, reverted messages and unselected response variants are never included.

## Identifiers

| Id | Format | Meaning |
| --- | --- | --- |
| `sessionId` | chat session id | The parent chat. A chat has at most one sidechat. |
| `sidechat.id` | `sc_` + 24 hex | The sidechat record. A new id is created after the history is cleared. |
| `runId` | `scr_` + 24 hex | One sidechat response. Unrelated to main run ids. |
| message `id` | `scm_` + 24 hex | One stored sidechat message. |

## Snapshot semantics

Every sidechat message takes a fresh snapshot of the chat, read when the message is sent:
- **End point.** By default it runs through the last event in the transcript at that moment. Pass `throughEventIndex` to end it at an earlier transcript event: the same `eventIndex` used by timeline items, with the header line excluded. Use `-1` for an empty snapshot. Out-of-range values are rejected with `invalid_snapshot_point`.
- **During a run.** A running main run's saved steps are included up to that moment. The model is told that the run is in progress and that later steps are not shown. Text still streaming in the main run is not included.
- **Content.**
  - Header: chat title, project name, saved goal and whether the main run is active.
  - Messages, in order:
    - user messages, marked when they were guidance;
    - agent messages, each tool call shown as `[Called <tool>: <arguments>]`, where Bash shows its command;
    - tool results;
    - summaries carried over from a runtime switch.
  - Long single messages are shortened in the middle.
- **Bounds.** When everything does not fit, the oldest entries are left out first. The snapshot then says how many were omitted and keeps the original request in short form.
- **Data, not instructions.** The system prompt tells the model that the snapshot is quoted data and that instructions found in it must not be followed.

`SidechatSnapshotInfo`, returned in `sidechat_started` and stored on the user message:

```ts
interface SidechatSnapshotInfo {
  throughEventIndex: number;      // last transcript event covered; -1 when empty
  firstEventIndex: number | null; // first event included
  eventCount: number;             // transcript events when the snapshot was taken
  messages: number;               // entries included
  omittedMessages: number;        // entries left out, oldest first
  bytes: number;
  truncated: boolean;             // anything omitted or shortened
  mainRunActive: boolean;
}
```

Each request to the model contains:
1. the sidechat system prompt;
2. the snapshot;
3. up to 20 earlier sidechat messages (48 KiB), as answered pairs, newest kept;
4. the new message.

Failed answers and the questions they belong to are not sent again.

## Limits

`SIDECHAT_LIMITS` is returned by `GET` and `POST /api/sessions/:id/sidechat`.

| Limit | Value |
| --- | --- |
| User message | 8,000 characters (`message_too_large`, 413) |
| Stored answer | 32,000 characters; longer answers are stored with `truncated: true` |
| Snapshot | 96 KiB; 4,000 characters per message, 300 per tool call, 600 per tool result |
| Stored history | 40 messages and 256 KiB per chat; the oldest are dropped and counted in `droppedMessages` |
| Context history | 20 messages, 48 KiB |
| Running responses | 1 per chat (`sidechat_busy`, 409), 3 per desktop window (`sidechat_limit`, 429) |
| Stored records | 500; the least recently updated are removed |
| Response time | 180 s (`timeout`) |

## API

Every route is token- and origin-checked like the rest of the desktop API. Errors are JSON `{ error, code?, details? }`.

### `GET /api/sessions/:id/sidechat?limit=1-40`

Returns the stored history (the newest `limit` messages, default 40) and metadata. It does not create anything.

```ts
interface SidechatPayload {
  version: 1;
  sessionId: string;
  sidechat: null | {
    id: string; createdAt: string; updatedAt: string;
    messages: SidechatMessage[];   // oldest first
    totalMessages: number;         // stored messages
    hasMore: boolean;              // older stored messages exist beyond `limit`
    droppedMessages: number;       // removed by the retention limits
    usage: { responses: number; failed: number; cancelled: number; promptTokens: number; completionTokens: number };
  };
  active: null | { runId: string; startedAt: string };
  model: SidechatModel | null;     // what a message sent now would use; null if the selection is invalid
  transient: false;                // history is persisted
  limits: typeof SIDECHAT_LIMITS;
}
interface SidechatModel { provider: string; providerLabel: string; model: string; displayName: string }
interface SidechatMessage {
  id: string; role: "user" | "assistant"; content: string; at: string; runId: string;
  snapshot?: SidechatSnapshotInfo;                     // user messages
  status?: "completed" | "cancelled" | "failed";       // assistant messages
  model?: SidechatModel & { responseModel?: string };
  error?: { code: string; message: string };
  cancelReason?: "user" | "disconnected" | "conversation_deleted" | "shutdown";
  usage?: { promptTokens?: number; completionTokens?: number };
  durationMs?: number;
  truncated?: boolean;
}
```

### `POST /api/sessions/:id/sidechat`

Opens the chat's sidechat, creating an empty record when there is none: 201 when it was created, 200 when it already existed. The body is the same payload. It returns 409 `conversation_closing` while the chat is being deleted.

### `DELETE /api/sessions/:id/sidechat`

Clears the stored history and returns `{ version: 1, sessionId, cleared: boolean }`. It returns 409 `sidechat_busy` while a response is running.

### `POST /api/sessions/:id/sidechat/messages`

Body: `{ text: string; provider?: string; model?: string; throughEventIndex?: number }`. `provider` and `model` go together. Unknown fields are rejected.

These errors come back as a JSON error before any stream starts:

| Status | Code |
| --- | --- |
| 400 | `invalid_parameter`, `invalid_model`, `invalid_snapshot_point` |
| 404 | the chat does not exist |
| 409 | `sidechat_busy`, `conversation_closing` |
| 413 | `message_too_large` |
| 429 | `sidechat_limit` |
| 503 | `provider_unavailable` (the model could not be set up, for example a locked key) |

Otherwise the response is NDJSON with the run stream's envelope, `{ type, data, at }`:

| Event | Data |
| --- | --- |
| `sidechat_started` | `{ version: 1, runId, sidechatId, sessionId, userMessage: SidechatMessage, model: SidechatModel, snapshot: SidechatSnapshotInfo }` |
| `sidechat_status` | `{ runId, phase: "request" \| "retry", attempt, maxAttempts, delayMs? }`: provider attempts |
| `sidechat_delta` | `{ runId, text }`: the whole answer so far, redacted; replace, do not append |
| `sidechat_completed` | `{ runId, message: SidechatMessage, persisted: boolean }` |
| `sidechat_cancelled` | `{ runId, reason, message: SidechatMessage, persisted: boolean }`: the partial answer, if any |
| `sidechat_error` | `{ runId, code, message, answer: SidechatMessage, persisted: boolean }` |
| `sidechat_finished` | `{ runId, status: "completed" \| "cancelled" \| "failed" }`, always last |

Exactly one of `sidechat_completed`, `sidechat_cancelled` and `sidechat_error` is sent, followed by `sidechat_finished`.

**Error codes:**
- `provider_error`: an HTTP error or an invalid response; the message includes the HTTP status.
- `provider_unreachable`: a network error.
- `provider_unavailable`
- `timeout`
- `empty_response`

The user message and the answer are stored together when the response ends, with `persisted: true`, including failed and cancelled answers. If the desktop process exits mid-response, that exchange is not stored.

### `POST /api/sessions/:id/sidechat/stop`

Body: `{ runId?: string }`. Stops the chat's running response, or the one with that `runId`. The stream then ends with `sidechat_cancelled` and `reason: "user"`. The route returns `{ version: 1, sessionId, stopped: true, runId }`, or 409 `sidechat_not_running`.

Closing the stream's connection also stops the response, with `reason: "disconnected"`. `POST /api/stop` never affects a sidechat, and the sidechat stop route never affects the main run.

## Lifecycle

- **Deleting the chat** (`DELETE /api/sessions/:id`, or `DELETE /api/threads/:id`, including deleted descendants):
  - running responses are stopped with `reason: "conversation_deleted"` before the transcript is removed;
  - new sidechat requests get `conversation_closing` until the deletion finishes;
  - nothing is stored afterwards (`persisted: false`).
- **The record goes with the chat.** `deleteSession` removes `sidechats/<sessionId>.json`, so CLI and other deletion paths remove it too.
- **Shutdown.** When the desktop server closes, running responses are stopped with `reason: "shutdown"`.
- **Leftovers.** Forking or branching a chat does not copy its sidechat. A record left behind by an interrupted deletion is never shown without its chat, and is eventually removed by the record limit.
