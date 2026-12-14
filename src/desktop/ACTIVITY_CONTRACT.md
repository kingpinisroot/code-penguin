# Activity contract (version 1)

Backend data for two renderer features:

1. **Grouped tool activity in the transcript.** Consecutive tool rows collapse into a group whose header lists what happened ("Ran commands, searched the web"); each row shows a one-line summary and expands to the actual command, query or input plus bounded output.
2. **The side panel** with workspace Changes, Sidechat, Subagents and Sources, each shown only when it has something.

Everything is additive. Existing fields keep their shape, and nothing stored is rewritten: per-call data is derived from the saved tool call and result on every load, exactly as the live event builds it.

Implementation: `src/core/tool-display.ts`, `src/core/tool-sources.ts`, `src/desktop/activity.ts`, the helper lifecycle in `src/core/loop.ts` (`runSubagentTask`), Codex item details in `src/runtime/codex.ts` (`activityDetails`) and `src/desktop/runtime-chat.ts`. Tests: `test/core/tool-display.test.mjs`, `test/core/tool-sources.test.mjs`, `test/core/subagent-tool.test.mjs`, `test/desktop/activity.test.mjs`, `test/desktop/activity-run.test.mjs`.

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

Native Penguin runs only, when the `task` tool is available (helpers enabled, not plan mode). Helpers cannot delegate further, and there is no chat-with-helper feature.

### Live events (run stream)

Both now carry `turnId`, like tool events.

```ts
// type "agent_started"
{ id: string;            // the task tool call ID: equals tool_start.data.id and history toolCallId
  name: string;          // helper name, e.g. "explore"
  prompt: string;        // unchanged, full prompt (existing field)
  task: string;          // new: redacted, ≤ 2000 characters
  taskTruncated?: true;
  status: "running";
  startedAt: string;     // ISO time
  turnId?: string }

// type "agent_finished" — exactly once after every agent_started, including failures and stopped runs
{ id: string; name: string; agent: string;
  status: "completed" | "failed" | "stopped";
  success: boolean;
  startedAt: string; finishedAt: string; durationMs: number;
  summary?: string;      // new: redacted final answer, ≤ 4000 characters
  summaryTruncated?: true;
  output?: string;       // existing field, up to 50 000 characters; prefer `summary`
  toolsUsed?: string[]; turns?: number;
  error?: string;        // failed or stopped
  turnId?: string }
```

`agent_event` (nested tool events of the helper) and `agent_delta` (streamed helper text) are unchanged. Before this revision a stopped run or a helper that threw sent no `agent_finished`; it is now guaranteed.

### Saved history

The `task` tool item's `display.subagent`:

```ts
interface SubagentDisplay {
  name: string;
  task?: string; taskTruncated?: boolean;       // ≤ 2000
  status: "running" | "completed" | "failed" | "stopped";
  summary?: string; summaryTruncated?: boolean; // ≤ 4000
  turns?: number;
  toolsUsed?: string[];                         // ≤ 20 names
  durationMs?: number;                          // results saved from this revision on
  error?: string;
}
```

The task tool result (model-facing and saved) gained `durationMs`.

**Not recoverable:** a helper that was still running when the window reloaded. Reloading closes the run stream, which stops the run; the helper then has no saved result. Show only what the stream reported.

### Other runtimes

Codex and Antigravity do not report child-agent lifecycle through the adapters, so their chats have no subagents. Hide the section.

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
    finishedAt: string;
  }>;                     // oldest first, ≤ 100
  truncated: { sources: boolean; subagents: boolean };
  limits: { sources: 200; subagents: 100 };
}
```

**Live updates.** Load `activity` when a chat opens. During a run, add sources from each `tool_end.data.display.sources` and `runtime_activity.data.display.sources` (dedupe by `id`), and track helpers from `agent_started`/`agent_finished` (key `id`). After the run, reloading the session gives the same entries with the same IDs.

Codex transcripts saved before this revision have no `activities`, so their sources are not recoverable; native transcripts of any age are derived from their saved results.

## 5. Side-panel sections and their APIs

| Section | Show when | Data |
| --- | --- | --- |
| Changes | `GET /api/git/status` returns `repository: true` and `files.length > 0` | Existing: `counts` and `files` from `/api/git/status`, pages from `/api/git/changes`, per-file `/api/git/diff`; refresh on `git_changed`/`workspace_changed` from `GET /api/workbench/events` (`WORKBENCH_CONTRACT.md`). These are project-workspace changes, not per-conversation. Per-call edits in this chat are the inline `changes` artifacts on tool items. A non-Git workspace is `repository: false`, not an error; failures use the workbench error shape (`git_unavailable`, `git_failed`, `git_timeout`, …): hide the section or show its message. |
| Sidechat | `GET /api/sessions/:id/sidechat` returns `sidechat !== null` or `active !== null` | Existing (`SIDECHAT_CONTRACT.md`). |
| Subagents | `activity.subagents.length > 0` or a live `agent_started` | §3, §4 |
| Sources | `activity.sources.length > 0` or a live display with `sources` | §2, §4 |

No new routes were added. `GET /api/agents` (project-wide helper history across the 25 most recent chats) is unchanged; use `activity.subagents` for one conversation.
