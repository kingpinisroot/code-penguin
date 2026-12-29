# Activity contract (version 1)

Backend data for two renderer features:

1. **Grouped tool activity in the transcript.** Consecutive tool rows collapse into a group whose header lists what happened ("Ran commands, searched the web"); each row shows a one-line summary and expands to the actual command, query or input plus bounded output.
2. **The side panel** with workspace Changes, Sidechat, Subagents and Sources, each shown only when it has something.

**Revision 3** (additive; `version` stays 1): saved, read-only helper transcripts and their route (§3), `hasTranscript` on `agent_finished` and `activity.subagents[]`, `turnId` and reduced payloads on `agent_event`/`agent_delta` (§3), and `repoName` plus line totals `stats` on `GET /api/git/status` for the Changes header (§5). Related backend changes for the same frontend slice: Antigravity models are a catalog (`docs/RUNTIMES.md`) and a prompt to another runtime hands off in one turn (`RUN_TURNS_CONTRACT.md`).

Everything is additive. Existing fields keep their shape, and nothing stored is rewritten: per-call data is derived from the saved tool call and result on every load, exactly as the live event builds it.

Implementation: `src/core/tool-display.ts`, `src/core/tool-sources.ts`, `src/desktop/activity.ts`, the helper lifecycle in `src/core/tool-runner.ts` (`runSubagentTask`), Codex item details in `src/runtime/codex.ts` (`activityDetails`) and `src/desktop/runtime-chat.ts`. Helper transcripts: `src/subagents/transcript.ts` (capture bounds, redaction, store), `src/subagents/manager.ts` (capture), `src/desktop/sessions-api.ts` (route). Tests: `test/core/tool-display.test.mjs`, `test/core/tool-sources.test.mjs`, `test/core/subagent-tool.test.mjs`, `test/desktop/activity.test.mjs`, `test/desktop/activity-run.test.mjs`, `test/subagents/transcript.test.mjs`, `test/desktop/subagent-transcripts.test.mjs`, `test/desktop/workbench-stats.test.mjs`.

## 1. Tool rows and groups

Use `display` (`TOOL_EVENTS_CONTRACT.md`, revision 2) on `tool_start`, `tool_end`, `tool_error`, `runtime_activity`, the live tool `message`, and history tool items.

| Row part | Field |
| --- | --- |
| Group header | Distinct `display.category` values of the rows in the group, in order of first appearance, mapped to phrases (table in `TOOL_EVENTS_CONTRACT.md`) |
| Row label | `display.summary` |
| Server badge | `display.mcp.server` (and `display.mcp.tool`) |
| Status chip | `display.status`, plus `exitCode` / `timedOut` / `outcome` |
| Expanded: what was asked | `display.command` (+ `cwd`) for commands, otherwise `display.input[]` as label/value pairs; show "N more arguments hidden" when `inputOmitted` |
| Expanded: what came back | `stdout`/`stderr` (bash), otherwise `output`; a `truncated` stream has more in the raw result |
| Expanded: sources | `display.sources[]` |
| Expanded: helper | `display.subagent` (task, status, summary, turns, tools used, duration) |
| Expanded: error | `display.error` |

Match rows by `data.id` (`tool_*`, `runtime_activity`) = history `toolCallId`; group by `turnId`. A row with no `display` (older servers) falls back to the current `args`/`result` parsing.

MCP results with `isError: true` now report `status: "failed"`.

**Reconnection.** History items for a call are identical to the final live `tool_end` display except `durationMs`, which only live events carry.

## 2. Sources

```ts
interface ToolSource {
  id: string;            // "src_" + 16 hex chars, derived from the URL: equal live and after reload
  url: string;           // public http(s) URL, sanitized (see below)
  host: string;          // URL hostname, for compact display and favicons
  title?: string;        // single line, ≤ 200 characters; absent when the result gave none (show `host`)
  kind: "search_result" | "page" | "resource";
  origin: "mcp" | "browser" | "codex";
  server?: string;       // MCP server name (origin "mcp")
}
```

**Where they come from.** Only structured tool results; never the assistant's text, prose in a result, or a guess:

| Producer | Sources |
| --- | --- |
| Native MCP calls (`mcp__<server>__<tool>`), successful results | `resource_link` blocks and embedded `resource` blocks with web URIs (kind `resource`); result lists in `structuredContent` or in JSON text blocks: objects with a `url`/`html_url`/`link`/`href` **and** a `title`/`name` (kind `search_result`); labeled `Title: …` / `URL: …` text lists, the format some search servers use (kind `search_result`). Error results have none. |
| `browserNavigate` that loaded (`navigation.outcome: "loaded"`) | The loaded URL and page title (kind `page`, origin `browser`). Local previews and dev servers are excluded by the URL rules. |
| Codex `webSearch` items, completed | The page an `openPage`/`findInPage` action opened (kind `page`, origin `codex`). Codex does not report its search results, so a plain search has a query and no sources. |
| Codex `mcpToolCall` items, completed | Same rules as native MCP results. |
| Antigravity, other built-in tools | None. |

**URL rules** (`safeSourceUrl`): `http:`/`https:` only; at most 2048 characters; no whitespace, control or bidi characters; no user info; not loopback, private, link-local, CGNAT, multicast or unspecified IPv4/IPv6 addresses, IPv4-mapped IPv6, single-label hosts, or `.localhost`, `.local`, `.internal`, `.intranet`, `.lan`, `.home`, `.corp`, `.home.arpa`. Query parameters whose names look like credentials (token, secret, password, signature, credential, session, auth, api key, `key`, `sig`, `code`, `sid`, `jwt`) are removed, and the fragment is dropped. At most 20 sources per call, unique by URL. Stored sources are revalidated whenever history loads.

Display `title` and `url` as text (never as HTML) and open a source in the system browser, not inside the app window.

## 3. Subagents (helper agents)

All top-level chat runtimes report helpers uniformly: native Penguin runs (`task` and `delegate_task`), cross-runtime `delegate_task` calls from external runtimes, OpenCode child sessions (`opencode/child-session`, `opencode/session/child_update`), and Claude Code `Task`/`Agent` calls. Helpers cannot delegate further (depth 1), and there is no chat-with-helper feature.

### Live events (run stream)

All lifecycle events carry `turnId`, plus optional target metadata (`runtime`, `runtimeLabel`, `model`, `provider`, `delegated`).

```ts
// type "agent_started"
{ id: string;            // task toolCallId, delegate_task subagentId, or external child session/tool ID
  name: string;          // helper or target model/title label
  prompt?: string;       // native `task` only: same redacted, bounded text as `task`
  task: string;          // redacted, ≤ 2000 characters
  taskTruncated?: true;
  status: "running" | "queued"; // queued: waits for a free delegate slot
  canStop?: boolean;     // POST /api/subagent/stop works for it
  background?: true;     // delegate_task in the background: the lead does not wait for it (see below)
  startedAt: string;     // ISO time
  runtime?: string; runtimeLabel?: string; model?: string; provider?: string; delegated?: true;
  turnId?: string }

// type "agent_finished" — exactly once after every agent_started, including failures and stopped runs
{ id: string; name: string; agent?: string;
  status: "completed" | "failed" | "stopped";
  success?: boolean;
  startedAt: string; finishedAt: string; durationMs: number;
  summary?: string;      // redacted final answer, ≤ 4000 characters
  summaryTruncated?: true;
  output?: string;       // native `task` up to 50 000 characters; prefer `summary`
  toolsUsed?: string[]; turns?: number;
  error?: string;        // failed or stopped
  hasTranscript: boolean; // a transcript was saved; fetch it with the route below
  runtime?: string; runtimeLabel?: string; model?: string; provider?: string; delegated?: true;
  turnId?: string }
```

Before revision 2 a stopped run or a helper that threw sent no `agent_finished`; it is now guaranteed.

**Live helper chat (revision 3).** `agent_event` (nested events of the helper) and `agent_delta` (streamed helper text) now carry `turnId` too. For nested tool events the payload is reduced to what a renderer needs; raw `args` and `result` (file contents, full command output) are no longer forwarded:

```ts
// type "agent_event"
{ id: string;            // the helper's task tool call ID (agent_started.id)
  event:
    | { type: "tool_start" | "tool_end" | "tool_error";
        data: { id: string;           // the helper's own tool call ID
                name: string; tool: string;   // tool name (both kept for older renderers)
                display: ToolDisplay;         // TOOL_EVENTS_CONTRACT.md, same as the parent's tool events
                durationMs?: number;          // tool_end / tool_error
                error?: string } }            // tool_error, redacted, ≤ 1000
    | { type: string; data: unknown };        // other helper events, unchanged (e.g. "log", "context")
  turnId?: string }
// type "agent_delta"
{ id: string; text: string; turnId?: string }  // streamed answer text of the helper's current model turn
```

Render a running helper as a chat: its `task`, then rows from `agent_event` tool displays (match start/end by `event.data.id`), and the streaming text from `agent_delta`. After `agent_finished` with `hasTranscript: true`, replace the live view with the saved transcript.

### Live state and stopping

```ts
// type "agent_status"
{ id: string;
  status?: "queued" | "running" | "waiting_approval" | "stopping";
  activity?: string;     // tool or phase: "Grep", "thinking", "writing", …
  startedAt?: string;    // when a queued helper starts
  turnId?: string }
```

Every event of a helper counts as a sign of life: show the state, the activity and the time since the last event. During a long silent phase an unchanged activity repeats about once a second.

`POST /api/subagent/stop { id, subagentId }` ends one helper. Its open approvals are denied, `agent_status` reports `stopping`, and `agent_finished` follows with `status: "stopped"` and `error: "The user stopped this subagent before it finished."`. The lead gets that as the tool result, with a note not to start the helper again, and continues. The transcript saves the same reason.

### Saved helper transcript (revision 3)

`GET /api/sessions/:id/subagents/:subagentId` (read-only; `subagentId` is the task tool call ID, URL-encoded) returns:

```ts
{ subagent: {
    id: string; name: string;
    status: "completed" | "failed" | "stopped";
    task: string; taskTruncated: boolean;           // ≤ 2000
    summary: string | null; summaryTruncated: boolean; // ≤ 4000
    error: string | null;                           // ≤ 1000
    turns: number | null; toolsUsed: string[];      // ≤ 20 names
    durationMs: number | null; startedAt: string | null; finishedAt: string | null;
    hasTranscript: boolean;  // false: an older chat without a saved transcript; entries is []
    truncated: boolean;      // entries were dropped or clipped to fit the limits
    entries: SubagentTranscriptEntry[];             // oldest first, ≤ 100
    runtime?: string; runtimeLabel?: string;        // optional target/source runtime
    model?: string; provider?: string; delegated?: true;
} }
type SubagentTranscriptEntry =
  | { kind: "task"; text: string; truncated?: true }        // always first: the delegated task (≤ 8000)
  | { kind: "user"; text: string; truncated?: true }        // rare: later user-role messages inside the helper
  | { kind: "assistant"; text: string; truncated?: true;    // text ≤ 8000, may be "" when only reasoning
      reasoning?: string; reasoningTruncated?: true }       // redacted summary, ≤ 4000
  | { kind: "tool"; toolCallId: string; name: string; display: ToolDisplay };
```

- Tool entries are the helper's calls in order, each paired with its result. `display` is the same renderer description as live tool events (allowlisted inputs, never `writeFile`/`editFile` contents, secrets redacted) with `stdout`/`stderr`/`output` cut to 4096 characters (`truncated: true`) and no nested `subagent`. A call that never returned has `status: "stopped"`, `error: "Run stopped"`.
- Limits: 100 entries (the task plus the most recent 99), 256 KiB per transcript as JSON (oldest entries after the task are dropped first), 500 transcripts per conversation (later helpers get `hasTranscript: false`). Any dropping or clipping sets `truncated: true`.
- Saved for native desktop runs that have a session, including failed and stopped helpers (captured up to the point they ended). Stored under `$PENGUIN_HOME/subagent-transcripts/<sessionId>/` (0700 folders, 0600 files written atomically, symlinks refused) and deleted with the conversation (`DELETE /api/sessions/:id`, `DELETE /api/threads/:id`). Every read revalidates and redacts the file again.
- Fallback: when the timeline has the helper but no transcript was saved (older chats, helpers over the limit), the route returns the timeline's details with `hasTranscript: false` and `entries: []` instead of failing.
- Errors: 404 `{ error, code: "subagent_not_found" }` when the conversation has no such helper (or the ID cannot be decoded); 404 when the conversation does not exist; 400 for an invalid session ID. While a helper is still running it has no saved result yet: the route answers 404 and the live events are the source.

### Saved history and other runtimes

The `task` / `delegate_task` tool item's `display.subagent` and external runtime `activities[].display.subagent` (persisted via `storedActivities` on reload; `storedToolDisplay` still omits `subagent`):

```ts
interface SubagentDisplay {
  id?: string;           // present when different from toolCallId (delegate_task subagentId, external child ID)
  name: string;
  task?: string; taskTruncated?: boolean;       // ≤ 2000
  status: "running" | "completed" | "failed" | "stopped";
  summary?: string; summaryTruncated?: boolean; // ≤ 4000
  turns?: number;
  toolsUsed?: string[];                         // ≤ 20 names
  durationMs?: number;
  error?: string;
  runtime?: string; runtimeLabel?: string; model?: string; provider?: string; delegated?: boolean;
}
```

**Not recoverable:** a helper that was still running when the window reloaded. Reloading closes the run stream, which stops the run; any in-flight external helper is finalized on teardown.

## 4. Conversation aggregate: `GET /api/sessions/:id`

The session payload has a new `activity` field, derived from `timeline` each time it loads:

```ts
interface ConversationActivity {
  version: 1;
  sources: Array<ToolSource & {
    toolCallId: string;   // the call (native) or Codex item ID that returned it first
    messageId: string;    // the timeline item holding that result
    turnId?: string;
    at: string;           // when that result was saved
  }>;                     // unique by URL, first-returned order, ≤ 200
  subagents: Array<Omit<SubagentDisplay, "status"> & {
    id: string;           // task tool call ID (= live agent_* id)
    messageId: string; turnId?: string;
    status: "completed" | "failed" | "stopped";
    startedAt?: string;   // finishedAt − durationMs, or when the delegating message was saved (older transcripts)
    finishedAt: string;   // when the call ended; its result may have been saved later, behind an earlier call's
    hasTranscript: boolean; // revision 3: a saved transcript exists (GET /api/sessions/:id/subagents/:id)
  }>;                     // oldest first, ≤ 100
  truncated: { sources: boolean; subagents: boolean };
  limits: { sources: 200; subagents: 100 };
}
```

**Live updates.** Load `activity` when a chat opens. During a run, add sources from each `tool_end.data.display.sources` and `runtime_activity.data.display.sources` (dedupe by `id`), and track helpers from `agent_started`/`agent_finished` (key `id`). After the run, reloading the session gives the same entries with the same IDs.

Codex transcripts saved before this revision have no `activities`, so their sources are not recoverable; native transcripts of any age are derived from their saved results.

## 5. Side-panel sections and their APIs

Tools remains available when the conversation has no activity. Its Context group contains Chat Details, Memory Drafts and Artifacts. Each has a separate count. Chat Details displays an empty message when all its sections are hidden. New activity marks Tools and Chat Details until the leaf is visible, including across Settings suspension. Changes opens Git → Diffs and Side Chat opens within Tools. The former Details split no longer creates a second column.

| Section | Show when | Data |
| --- | --- | --- |
| Changes | `GET /api/git/status` returns `repository: true` and `files.length > 0` | Header: `repoName` and the line totals `stats.additions` / `stats.deletions` (revision 3; a lower bound when `stats.truncated`, see `WORKBENCH_CONTRACT.md`). Existing: `counts` and `files` from `/api/git/status`, pages from `/api/git/changes`, per-file `/api/git/diff`; refresh on `git_changed`/`workspace_changed` from `GET /api/workbench/events` (`WORKBENCH_CONTRACT.md`). These are project-workspace changes, not per-conversation. Per-call edits in this chat are the inline `changes` artifacts on tool items. A non-Git workspace is `repository: false`, not an error; failures use the workbench error shape (`git_unavailable`, `git_failed`, `git_timeout`, …): hide the section or show its message. |
| Sidechat | `GET /api/sessions/:id/sidechat` returns `sidechat !== null` or `active !== null` | Existing (`SIDECHAT_CONTRACT.md`). |
| Subagents | `activity.subagents.length > 0` or a live `agent_started` | §3, §4 |
| Sources | `activity.sources.length > 0` or a live display with `sources` | §2, §4 |

Revision 3 adds one read-only route, `GET /api/sessions/:id/subagents/:subagentId` (§3), and additive fields (`hasTranscript`, `repoName`, `stats`). `GET /api/agents` (project-wide helper history across the 25 most recent chats) is unchanged; use `activity.subagents` for one conversation.
