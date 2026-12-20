# Tool event display contract (version 1)

Tool events in the run stream carry the raw tool arguments and results. For Bash, the result includes `stdout`, `stderr`, `exitCode`, `timedOut`, `isolation` and the sandbox's `enforcement` report. A renderer that prints these shows the command twice and dumps internal enforcement metadata.

Each tool event and saved tool result now also carries `display`: a compact, renderer-ready description built by the server. It is additive. The existing fields keep their shape, so current renderers and saved transcripts keep working.

Revision 2 (still `version: 1`, additive) adds `category`, `summary`, `mcp`, `input`, `inputOmitted`, `output` for non-command tools, `sources` and `subagent`. The side panel built on them (Sources, Subagents) is described in `ACTIVITY_CONTRACT.md`.

Implementation: `src/core/tool-display.ts` (sources: `src/core/tool-sources.ts`). Producers:
- `src/core/loop.ts`: `tool_start`, `tool_end`, `tool_error`;
- `src/desktop/chat.ts`: saved history;
- `src/desktop/runtime-chat.ts`: Codex `runtime_activity`.

Tests: `test/core/tool-display.test.mjs`.

## Shape

```ts
interface ToolDisplay {
  version: 1;
  kind: "command" | "tool";        // "command": Penguin bash, Codex commandExecution
  title: string;                   // "Bash", "Command", or the raw tool name (unchanged; use `summary` for text)
  status: "running" | "completed" | "failed" | "stopped";
  category: ToolActivityCategory;  // revision 2: group hint from the tool name, never from results
  summary: string;                 // revision 2: one line, at most 200 characters, e.g. "Read src/app.ts"
  mcp?: { server: string; tool: string };   // revision 2: MCP calls (parsed from mcp__<server>__<tool>)
  input?: ToolDisplayField[];      // revision 2: safe input values (query, path, URL, MCP arguments)
  inputOmitted?: number;           // revision 2: arguments left out (secret-looking names, over 8 fields)
  sources?: ToolSource[];          // revision 2: validated web sources this call returned; absent when none
  subagent?: SubagentDisplay;      // revision 2: the `task` tool only
  command?: string;                // the command exactly as run (kind "command"), at most 8 KiB
  commandTruncated?: boolean;
  cwd?: string;                    // only when the call set one
  exitCode?: number | null;        // finished commands
  timedOut?: boolean;              // status is "failed"; exit code 124
  stdout?: ToolDisplayOutput;      // Penguin bash; omitted when empty
  stderr?: ToolDisplayOutput;
  output?: ToolDisplayOutput;      // Codex combined output; revision 2: result text of non-command tools
                                   // (MCP text blocks, plain text, or pretty JSON), at most 4 KiB;
                                   // never for task or browserScreenshot
  error?: string;                  // failed or stopped calls, at most 1000 characters
  outcome?: string;                // typed failure, e.g. "connection_refused", "hidden"
  durationMs?: number;             // live events only
}
interface ToolDisplayOutput {
  text: string;                    // at most 16 KiB
  bytes: number;                   // size of the stream as the tool reported it
  truncated: boolean;              // more output exists than `text` (the tool's own 200 KiB cap included)
}
type ToolActivityCategory = "command" | "read" | "search" | "edit" | "web" | "browser" | "mcp" | "agent" | "memory" | "other";
interface ToolDisplayField { name: string; label: string; value: string; truncated?: boolean }  // value ≤ 2000 chars (JSON ≤ 500)
// ToolSource and SubagentDisplay: see ACTIVITY_CONTRACT.md.
```

`display` never contains serialized arguments, `timeoutMs`, `isolation` or `enforcement`.

**Safety (revision 2).** Every text field is passed through the session secret redactor (`Bearer …`, `sk-…`, `token=…`). Input fields come from an allowlist per built-in tool: file contents (`writeFile.content`, `editFile.oldString/newString`, patch bodies), `browserFill.value` and `memoryWrite.content` are never included; `applyPatch` shows only the file names. MCP arguments are shown generically, but names matching token/secret/password/auth/credential/cookie/session/api key/signature/private are omitted (counted in `inputOmitted`) and the same names are redacted inside nested objects. URL-valued fields have credentials and sensitive query values replaced by `[redacted]`.

**Categories.** `bash` → command; `readFile`, `listFiles`, `sourceList`, `sourceRead` → read; `grep`, `glob` → search; `writeFile`, `editFile`, `applyPatch`, `artifactWrite` → edit; `browser*` → browser; `memory*`, `proposeMemory`, `conversationSearch` → memory; `task` → agent; MCP tools → web when the tool is a fetch/scrape/crawl tool or a search tool on a web-search-like server (brave, tavily, exa, serp, bing, …), otherwise mcp; Codex `webSearch` → web, `fileChange` → edit; anything else → other. Suggested group header phrases: command "Ran commands", read "Read files", search "Searched files", edit "Edited files", web "Searched the web", browser "Used the browser", mcp "Used tools", agent "Ran helpers", memory "Used memory", other "Used tools".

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
| `agent_event` (nested helper tool events, native runs) | `data.event.data.display` | Revision 3: nested `tool_start`/`tool_end`/`tool_error` carry `{ id, name, tool, display, durationMs?, error? }` only, no raw `args`/`result`, plus `data.turnId` (`ACTIVITY_CONTRACT.md` §3). |
| Saved helper transcripts (`GET /api/sessions/:id/subagents/:subagentId`) | `entries[].display` | Revision 3: same display, revalidated on read, output streams ≤ 4096 characters. |
| `runtime_activity` (Codex) | `data.display` and `data.id` | `id` is the runtime's item id, the same on start and completion. For `commandExecution`, `command` and `exitCode` come from Codex, and the combined output is in `output`. Revision 2: `webSearch` gets the query or opened page, `mcpToolCall` gets `mcp`, safe `input` and result `sources`. |
| Saved Codex/Antigravity activity summary (history tool item with `name` "Codex") | `activities: Array<{ id, display }>` | Revision 2, new transcripts only: the run's last display per item id, at most 100, without `output` (the item's `content` text keeps it), sources revalidated on load. Ids equal the live `runtime_activity` `data.id`. |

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
