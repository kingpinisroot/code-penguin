# Tool event display contract (version 1)

Tool events in the run stream carry the raw tool arguments and results. For Bash, the result includes `stdout`, `stderr`, `exitCode`, `timedOut`, `isolation` and the sandbox's `enforcement` report. A renderer that prints these shows the command twice and dumps internal enforcement metadata.

Each tool event and saved tool result now also carries `display`: a compact, renderer-ready description built by the server. It is additive. The existing fields keep their shape, so current renderers and saved transcripts keep working.

Implementation: `src/core/tool-display.ts`. Producers:
- `src/core/loop.ts`: `tool_start`, `tool_end`, `tool_error`;
- `src/desktop/chat.ts`: saved history;
- `src/desktop/runtime-chat.ts`: Codex `runtime_activity`.

Tests: `test/core/tool-display.test.mjs`.

## Shape

```ts
interface ToolDisplay {
  version: 1;
  kind: "command" | "tool";        // "command": Penguin bash, Codex commandExecution
  title: string;                   // "Bash", "Command", or the tool name
  status: "running" | "completed" | "failed" | "stopped";
  command?: string;                // the command exactly as run (kind "command"), at most 8 KiB
  commandTruncated?: boolean;
  cwd?: string;                    // only when the call set one
  exitCode?: number | null;        // finished commands
  timedOut?: boolean;              // status is "failed"; exit code 124
  stdout?: ToolDisplayOutput;      // Penguin bash; omitted when empty
  stderr?: ToolDisplayOutput;
  output?: ToolDisplayOutput;      // runtimes that do not separate streams (Codex)
  error?: string;                  // failed or stopped calls, at most 1000 characters
  outcome?: string;                // typed failure, e.g. "connection_refused", "hidden"
  durationMs?: number;             // live events only
}
interface ToolDisplayOutput {
  text: string;                    // at most 16 KiB
  bytes: number;                   // size of the stream as the tool reported it
  truncated: boolean;              // more output exists than `text` (the tool's own 200 KiB cap included)
}
```

`display` never contains serialized arguments, `timeoutMs`, `isolation` or `enforcement`.

**Status for Bash:**

| Result | Status |
| --- | --- |
| exit code 0 | `completed` |
| exit code 130, not timed out | `stopped` |
| timed out (`timedOut`, exit code 124) | `failed` with `timedOut: true` |
| any other exit code | `failed` |
| `tool_error`: `"Run stopped"` or outcome `cancelled` | `stopped` |
| any other `tool_error` | `failed` |

## Where it appears

| Event or item | Field | Notes |
| --- | --- | --- |
| `tool_start` | `data.display` | `status: "running"`, with `command` and `cwd` |
| `tool_end` | `data.display` | Final status, exit code, streams and `durationMs` |
| `tool_error` | `data.display` | `error`, and `outcome` when `details` has one |
| Saved history tool items (the session payload's timeline, e.g. `GET /api/sessions/:id`) and the live `message` event for a native tool result | `display` | Built from the paired tool call and the stored result, so the live message equals the saved timeline item. Older transcripts get it when loaded. |
| `runtime_activity` (Codex) | `data.display` and `data.id` | `id` is the runtime's item id, the same on start and completion. For `commandExecution`, `command` and `exitCode` come from Codex, and the combined output is in `output`. |

## Renderer migration and fallback

Render a compact row from `display` when it is present:
- title and command on one line;
- a status chip, with the exit code;
- an expandable output area with `stdout`, `stderr` or `output`.

Do not also print `args` or `result` for that row. When `display` is absent (other producers, or older servers), fall back to the current `args`/`result` parsing (`toolOutcome` in `chat-turns.js`). Match `runtime_activity` start and completion by `data.id` instead of `[turnId, name]`.

No saved data is rewritten. `display` is derived on load, so there is no migration step, and downgrading simply ignores the field.

## Proposed later (not implemented)

Once the renderer reads `display`, the user-facing stream could stop sending raw copies:
- `tool_start.args` for Bash;
- `tool_end.result.enforcement`, `isolation` and the full `stdout`/`stderr`.

That removal would change the stream shape, so it should be opt-in per request, for example `POST /api/run { "toolEvents": 2 }`. The model-facing tool result and the saved transcript would stay unchanged.
