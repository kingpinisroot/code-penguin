# Frontend handoff: Code Penguin 0.2.4

This document describes the desktop backend contract. The chat renderer contract below covers the conversation, composer, and sidebar changes for GLM.

## Projects and chats

`GET /api/projects` returns `{ id, name, workspace, path, sources, sourceCount, active }[]`. `path` is a compatibility alias for `workspace` used by the 0.1.1 renderer; new code should use project IDs. A legacy workspace project gets a stable ID from its path and keeps its existing sources. `workspace` is optional and separate from sources; if it is null, agent runs use the workspace configured when the desktop launched.

- `POST /api/projects` with `{ name, workspace?, sources? }` creates a project and makes it active. `sources` accepts regular files and folders.
- `GET /api/projects/:id` reads a project.
- `PATCH /api/projects/:id` renames it with `{ name }`; it may also set `workspace` to an absolute directory or `null`.
- `DELETE /api/projects/:id` removes the project record only. It never deletes source files or conversations. Chats remain listable with `GET /api/sessions?projectId=:id`.
- `PUT /api/projects/active` with `{ id }` persists the active selection.
- `GET|PUT /api/projects/:id/sources` reads or replaces project-wide sources. The compatibility routes `/api/sources/project` still address the launch workspace's project.

Project sources are read-only references available to every chat in the project through `sourceList` and `sourceRead`. They are not copied. Conversation attachments are separate: create a chat with `POST /api/sessions` and `{ title, model, projectId, attachments }`, or edit them with `GET|PUT /api/sessions/:id/sources`. `GET /api/projects/:id/sessions` and `GET /api/sessions?projectId=:id` list project chats. Legacy sessions are associated with their old workspace project during listing.

Pass the chosen `projectId` to `/api/run` or `/api/tool`. When continuing a chat, its saved `projectId` and attachments are used; a conflicting project ID returns 409. A project with no workspace runs in the desktop's configured workspace. Source files remain read-only in this foundation; file edits target the run workspace.

## Skills import

`POST /api/skills/import` accepts `{ path }`, where `path` is an absolute `SKILL.md` path or a directory containing `SKILL.md`. It imports YAML frontmatter `name`, `description` and `tags`, plus the Markdown instructions after the closing `---`. The response is `{ skill: { id, name, description, instructions, tags, enabled } }`; it also saves the skill in the same preference store used by the existing Skills UI. `GET /api/bootstrap` returns the configured skills.

Imports reject symlinks, files over 256 KiB and instructions over 10,000 characters. Directory import reads only `SKILL.md`; it does not copy `scripts/`, references or other skill resources. Use the existing `chooseSources("file")` or `chooseSources("folder")` preload method to select the import path.

## Project Memory

- `GET /api/memory?projectId=:id` returns `{ projectId, directory, files }`; add `&name=note.md` to read `{ content, revision }`.
- `PUT /api/memory` accepts `{ projectId, name, content, revision }`. Use `revision: null` to create a note; updates must send the returned revision so stale edits receive 409.
- `POST /api/memory/import` accepts `{ projectId, path }` for a regular `.md` file and returns `{ projectId, name, directory }`. It will not overwrite an existing note.

Notes are ordinary Markdown up to 128 KiB. Projects with a workspace keep using `<workspace>/.penguin/memory/`. Workspace-less projects use `.penguin/projects/<projectId>/memory/` under the desktop's configured workspace. The agent's existing `memorySearch`, `memoryRead` and `memoryWrite` tools use the same project-specific directory during desktop runs. The existing `/api/memory` route defaults to the active project.

## Model and token metadata

The NDJSON `model_usage` event is emitted for each provider response:

```json
{
  "providerId": "openai-compatible",
  "providerName": "OpenAI",
  "requestedModel": "configured-name",
  "actualModel": "provider-reported-name",
  "modelSource": "reported",
  "contextWindow": 128000,
  "contextTokens": 4200,
  "contextTokensSource": "reported",
  "usage": {
    "reported": { "promptTokens": 4200, "completionTokens": 80 },
    "estimated": {}
  }
}
```

`actualModel` is omitted when the provider did not return one. `modelSource` is `reported` when a response model is available and `requested` otherwise. `providerId` identifies the provider implementation; `providerName` is the configured display label when one exists. Usage groups are cumulative for the current run; missing provider token counts go into `estimated`. `contextWindow` is only set when provider metadata supplies it, while `contextTokensSource` distinguishes reported prompt usage from the local estimate. Completed session metadata events retain this identity and usage; `/api/sessions/:id` includes the events.

## Appearance and plugins

Appearance preferences are persisted in Electron user data and returned by `/api/bootstrap` as `{ theme, accent, systemColor, density?, palette? }`. `PUT /api/preferences` accepts partial updates such as `{ kind: "appearance", systemColor: "ocean" }`; fields remain independent.

- `theme`: `system`, `light`, `dark`
- `accent`: `green`, `blue`, `purple`, `orange`, `rose`
- `systemColor`: `penguin`, `slate`, `ocean`, `sand`
- `density` defaults to `normal`. The `compact` preset reduces row heights and chat spacing.
- `palette` contains optional six-digit HEX overrides for background, surface, text and accent.

Interface autosaves appearance through the existing preferences API. The renderer derives contrast-safe display colors without overwriting the saved seeds. Invalid stored roles are ignored independently. Missing `systemColor` defaults to `penguin`.

`GET /api/plugins` and `bootstrap.plugins` retain the existing built-in, MCP, skill and agent entries, and append Penguin plugins with `kind: "penguin"`. MCP server entries remain a separate integration type.

## Existing desktop patterns

Keep the current TypeScript DOM helpers and authenticated `request()`/`stream()` transport in `src/desktop/api-client.ts` (mounted from `src/desktop/app.ts`). Source picker APIs are in `src/electron/preload.ts` (built to `dist/electron/preload.cjs`); encrypted credential storage stays in `src/electron/keyring.ts`. The backend still uses existing permission, approval and sandbox flows for tools.

## Conversation forks and branches

Zero-based positions in `events` are the selection keys. Reload them after an edit, since the edit replaces the transcript suffix. `GET /api/sessions/:id` includes the persisted `events`, session lineage (`parentSessionId`, `branchType`, `branchFromEventIndex`), conversation `settings`, and a normalized `tokenUsage` object.

- `POST /api/sessions/:id/fork` with `{ eventIndex, title? }` creates a standalone fork through that user or assistant message. The backend uses the source chat's last saved provider profile when it remains available, or the effective workspace provider to summarize the selected prefix. The new session contains one user hand-off message and copies the source project's ID and conversation attachments; it does not copy the old transcript or old usage. Project sources and project memory remain available through the inherited project. A prefix larger than 256 KiB is rejected with 413 so no part of the selected transcript is silently omitted.
- `POST /api/sessions/:id/edit` with `{ eventIndex, content }` accepts only a user message. It atomically rewrites that message and removes its later messages and responses in the same session. The earlier messages, their response variants, the chat settings, title, and attachments are retained. The edit changes the saved transcript only. File changes and earlier external tool effects remain in place.
- `POST /api/sessions/:id/regenerate` with `{ eventIndex, options? }` streams
  an alternative response in the same chat using the history before that
  assistant message. The stream uses the same approval, stop, and message
  events as `/api/run`. Preview messages carry `preview: true` and a run-scoped
  `responseId`. `variant_committed` with `{ eventIndex }` confirms the new
  variant was saved and selected. Reload session details after the stream.
  Stopping or failing before commit keeps the prior selection. Tools run with
  the usual permissions and can change the workspace during regeneration.
- An assistant timeline item with alternatives includes
  `variants: { selected, count }`. A1 is the original response.
  `PATCH /api/sessions/:id/variants` with `{ eventIndex, variant }` selects a
  one-based variant and returns the updated session. Its content, model,
  reasoning, and tool history appear in the session timeline. Subsequent
  provider requests use the selected transcript. Older regeneration branches
  remain readable.

Edit returns HTTP 200 with the same `id`, updated timeline, and `continueSession: true`. Continue with `POST /api/run` and `{ session: id, projectId, prompt: "", continueSession: true }`. Fork returns HTTP 201 with a new `id` and `continueSession: false`. Use the next ordinary `/api/run` prompt to continue that fork.

## Token usage provenance

`GET /api/sessions/:id/usage` returns:

```json
{
  "tokenUsage": {
    "reported": { "promptTokens": 12 },
    "estimated": { "completionTokens": 8 },
    "legacy": { "promptTokens": 10 },
    "availability": "available"
  }
}
```

`reported` values came from provider usage metadata. `estimated` values were counted locally where provider data was absent. `legacy` is an older aggregate `runUsage` record without per-turn provenance. The earlier loop populated these counters only from provider-returned usage fields when they were non-zero, but the saved aggregate cannot distinguish omitted/zero values or the provenance of each turn, so it remains in a separate historical bucket. When all three groups are empty, `availability` is `unavailable`. Zero is a valid known count in the new format. These groups are aggregated across the session and are independent of context-window usage for the latest response.

## Penguin Plugin Core

Installed Penguin plugins use a separate registry under `$PENGUIN_HOME/plugins/`. An install source is a local directory containing `penguin-plugin.json`:

```json
{
  "manifestVersion": 1,
  "id": "example-plugin",
  "name": "Example Plugin",
  "version": "1.0.0",
  "description": "Optional short description",
  "compatibility": { "minPenguinVersion": "0.2.0", "maxPenguinVersion": "0.9.0" },
  "permissions": ["tools.register"],
  "contributes": ["tools", "commands", "hooks", "ui"]
}
```

Version bounds are inclusive `X.Y.Z` values. Supported permission identifiers are `tools.register`, `commands.register`, `hooks.register`, `ui.register`, `filesystem.read`, `filesystem.write`, `network` and `shell.execute`. Contribution declarations are metadata. The composer can dispatch declarative command aliases to enabled skills. Plugin code stays outside the runtime.

- `POST /api/plugins/install` with `{ path }` copies a local plugin directory into the registry. It rejects symlinks, packages over 25 MiB or 2,000 directory entries, and duplicate IDs. New plugins start disabled with no granted permissions.
- `PUT /api/plugins/:id/permissions` with `{ granted: [...] }` records a subset of the manifest's requested permissions. Enabling requires all declared permissions to be granted.
- `PATCH /api/plugins/:id` with `{ enabled: true|false }` activates or deactivates the registry entry. An incompatible plugin cannot be activated.
- `DELETE /api/plugins/:id` removes the installed copy and registry entry; the original installation source is not modified.
- `GET /api/plugins/:id` reads one entry. `GET /api/plugins` and `bootstrap.plugins` include registry metadata, compatibility, permissions and declared contributions.

MCP remains the existing external-server integration and is not installed or activated through the Penguin plugin registry. Plugin lifecycle and permission state are persisted in the Penguin home, separate from Electron appearance/provider preferences.

## Chat renderer contract for GLM

Use `GET /api/sessions/:id` to hydrate the conversation from `timeline`. Edit,
variant selection, and fork responses include the same timeline shape. A timeline item
has `id`, `sessionId`, `eventIndex`, `role`, `content`, `timestamp`, and
`actions`. The ID is scoped to the chat, and `eventIndex` is the permanent
selection key for branch requests. Metadata events can cause gaps in event
indices. Existing clients can keep reading `events` and `messages`.

- User items can have `command: { name, skillId? }`. Their content is the task
  sent to the model. Render the command name separately if needed.
- Assistant items can have `responseModel`, `reasoning`, and `toolCalls`.
  Keep an assistant item if it has tools or reasoning even when answer text is
  empty. The optional reasoning is readable text returned by the provider,
  redacted and bounded before delivery. Encrypted blocks, signatures, and
  providers without readable reasoning produce no reasoning section. Reasoning
  is display metadata. It is omitted from provider replay, hand-offs, and
  Markdown exports.
- Tool result items use `toolCallId` and, when matched, `assistantEventIndex`.
  Key tool cards by the owning assistant and call ID. Older sessions receive
  generated call IDs paired in transcript order.
- Use `actions` to render Copy, Edit, Fork, and Regenerate. Copy uses
  `window.penguinDesktop.copyCode(content)` in Electron or the browser
  clipboard. Use the chat endpoints for the other three actions.
  An edit refreshes the current chat. Calling `/api/run` with an empty prompt
  and `continueSession: true` generates the replacement response.
  Regeneration streams directly into the existing chat.

### Streaming

`POST /api/run` keeps the authenticated NDJSON transport. Read an event's
payload from `data`.

| Event | Payload and handling |
| --- | --- |
| `started` | `{ id, command? }`. The ID addresses Stop and the optional command confirms the resolved submission. |
| `session` | The chat ID as a string. |
| `message_start` | `{ responseId, sessionId, role: "assistant" }`. Create a pending assistant item keyed by `responseId`. |
| `message_reasoning` | `{ responseId, text }` replaces the pending reasoning text. `{ responseId, delta, trim? }` optionally trims `trim` trailing characters before appending `delta`. The committed message carries its final reasoning. |
| `message_delta` | `{ responseId, delta, trim? }` (or `{ responseId, text }`). Append `delta` (after trimming `trim` trailing characters when present) to that pending item, or replace it with `text`. |
| `message` | A committed timeline item, with `responseId` when associated with a provider response. Replace the pending assistant using that ID. A saved index is available immediately for the message actions. |
| `finished` | `{ code, stopped }`. Clear any pending uncommitted item on stop or error. |

The old `delta` event still carries the same text without an ID. A renderer
using `message_delta` should consume that as its sole delta stream. Existing
`model_usage`, tool, and approval events still apply. The saved assistant
message is authoritative for completed text, model identity, and reasoning.

### Composer commands

Fetch `GET /api/commands?projectId=:id` before a new chat, or use
`GET /api/commands?session=:id` for a saved chat. When both are supplied, a
project mismatch returns 409. The result is `{ projectId, commands }` with
`{ name, kind, label, description, requiresSession, skillId?, pluginId? }`
items. The name omits the slash. Fetch again when the project, skills, or plugin
permissions change. The backend resolves the command again when it receives
the original slash text as the `prompt` for `POST /api/run`.

- `/ponytail [task]` selects the Ponytail skill in the default configuration.
  Other enabled skills with suitable IDs are available the same way. A skill
  invocation is scoped to the request and follows the ordinary provider,
  project, permissions, and approval paths.
- `/continue [follow-up]` needs an existing chat with a user message. A bare
  command resumes pending history without adding a user message. After a
  completed answer it adds a short continuation prompt. A supplied follow-up
  becomes the next user message.
- Unknown or disabled commands return 400 before starting the stream. Prefix
  a command-like prompt with a second slash to send it as literal text.
- An enabled Penguin plugin can contribute declarative aliases in its
  manifest. For example, with `"contributes": ["commands"]` and
  `"permissions": ["commands.register"]`, add
  `"commands": [{"name": "small-change", "skillId": "ponytail"}]`. The plugin
  must hold its grants and the target skill must be enabled in the chat's
  effective configuration. Built-ins take precedence, followed by skill IDs,
  then plugins ordered by ID. Alias contributions execute the selected
  skill's existing prompt flow without loading plugin code.

Native commands are described in the [0.2.4 backend interface](../../docs/BACKEND_0.2.4.md).
Local commands return `command_result` with a structured payload and a
human-readable `message`, followed by `finished`. Reload the session after a
settings update. Follow the returned session ID for `/fork`, or use the existing
Markdown export endpoint with the ID returned by `/save`.

### Sidebar actions

- Rename with `PATCH /api/sessions/:id` and `{ title }`. The response includes
  the saved title.
- Fork the whole chat with `POST /api/sessions/:id/fork` and `{}` or
  `{ title }`. The response is the new chat. An empty chat forks without
  requesting a provider summary. Message-level Fork still sends `eventIndex`.
- Open the workspace folder with `POST /api/sessions/:id/open-workspace`.
  The server resolves the directory from the chat and saved project. Check
  `bootstrap.capabilities.openWorkspaceFolder` to show the native action.
  The browser server returns 501. Session details include `workspaceFolder`
  for a browser copy-path fallback. A missing native workspace returns 404.

### Chat actions during a run

Each conversation has its own run slot, and a window runs up to three
conversations at once (see `CONCURRENT_RUNS_CONTRACT.md`). While a chat's run is
active, these actions stay available for that chat. Other changes to that chat's
history return 409 `session_busy`. Other chats are not affected.

| Action | Route | During a run |
| --- | --- | --- |
| Rename any chat | `PATCH /api/sessions/:id` `{ title }` | Allowed. The title is written to the session header through the same serialized, locked writer as the transcript, so running appends are kept. |
| Chat details | `GET /api/threads/:id/preview` | Allowed (read-only). Fork, Revert, Inject, Compact and Archive stay disabled with a visible reason; the running chat offers Stop and delete instead of Delete. |
| Pin, tags, read state | `PATCH /api/threads/:id` without `archived`, `POST /api/threads/:id/read` | Allowed. Header-only changes under the session file lock. Archiving the running chat returns 409 `session_busy`. |
| Export Markdown | `GET /api/sessions/:id/export` | Allowed. The export is read from one atomic version of the file. While the chat has a live run, it starts with `- **Status:** Exported during a run; the last turn may be incomplete.` |
| Stop and delete | `DELETE /api/threads/:id?descendants=detach\|delete&stopRun=true` | See below. |

**Stop and delete.** With `stopRun=true`, if a run in this window holds the lease of a chat being deleted (the chat, or a branch when `descendants=delete`), the server:
1. stops that run, as `POST /api/stop` does;
2. waits up to 30 s for it to finish: tools return, final transcript events are written, the lease is released and the run is removed from the window;
3. applies the normal delete and cascade semantics exclusively. Runs in other chats keep running.

The response is the normal delete response. The stopped run's stream still ends with `finished { stopped: true }`.

| Status | `code` | When |
| --- | --- | --- |
| 409 | `stop_timeout` | The run did not finish within 30 s. Nothing was deleted. |
| 409 | `session_busy` | A run in another window or process holds a lease. That run cannot be stopped from here. |
| 409 | `busy` | Another exclusive operation (for example a deletion) is in progress. |

Without `stopRun`, deleting a chat whose run is active returns 409 `session_busy`. Deleting any other chat is allowed. A session is never deleted while one of its tool calls is running.

## Screenshots, sidechat and compact tool rows (Astra)

The backend for these is done; the renderer work is not. Contracts:
- `BROWSER_AGENT_CONTRACT.md`, "Screenshots"
- `SIDECHAT_CONTRACT.md`
- `TOOL_EVENTS_CONTRACT.md`

**Browser screenshots.** No new events: `browserScreenshot` appears as a normal tool call. Renderer work:
- add `screenshot` to the activity list's action labels; its `detail` is like `1280×800 JPEG, 210 KB`;
- show the `tool_end` result's `screenshot` metadata (size) in the tool row. No image bytes reach the renderer;
- on `tool_error`, show `details.outcome`:
  - `hidden`: "Open the Browser tab so Penguin can take a screenshot";
  - `loading`, `page_changed`, `capture_failed`: short status text.

**Sidechat.** Renderer work:
1. Open: `POST /api/sessions/:id/sidechat` when the panel opens, then render `sidechat.messages` (oldest first, `hasMore` for older ones), `model`, `active` and `usage`.
2. Send: `POST /api/sessions/:id/sidechat/messages { text, provider?, model?, throughEventIndex? }`, then read the NDJSON:
   - on `sidechat_started`, add `userMessage` and show `model.displayName`, plus a "snapshot through message N / omitted M" hint from `snapshot`;
   - replace the answer text with each `sidechat_delta.text`;
   - end on `sidechat_completed`, `sidechat_cancelled` or `sidechat_error`, then `sidechat_finished`.
3. Stop: `POST /api/sessions/:id/sidechat/stop { runId }`. It is a separate Stop control from the main run's Stop.
4. Clear: `DELETE /api/sessions/:id/sidechat`.
5. Handle the 409/429 codes: `sidechat_busy`, `sidechat_limit`, `conversation_closing`.

Keep the sidechat visually separate from the main transcript. Never add its messages to the main timeline, and never call `/api/steer` or `/api/stop` from it. The sidechat is available while a main run is active.

**Compact tool rows.** Renderer work:
- build Bash and Codex command rows from `display`: title, `command` once, a status chip with the exit code, and collapsible `stdout`/`stderr`/`output`;
- read `display` on `tool_start`, `tool_end`, `tool_error`, `runtime_activity` and on history tool items;
- stop printing `args` and the raw `result` JSON for those rows;
- keep `toolOutcome` as the fallback when `display` is missing;
- match `runtime_activity` updates by `data.id`.


## Concurrent conversations, global MCP and turn limits (Astra)

Backend contracts: `CONCURRENT_RUNS_CONTRACT.md`, `MCP_GLOBAL_CONTRACT.md` and
`TURN_LIMIT_CONTRACT.md`. All changes are additive; existing fields keep their
meaning.

### Concurrent conversations

State model: replace the single "current run" with `runs: Map<runId, RunView>`,
where `RunView = { runId, sessionId, projectId, kind, status, stream, pendingApprovals, guidance }`.
Each chat looks up its run by `sessionId`.

- **Starting.** Send `clientRequestId` (a UUID per submission) with `POST /api/run`. On a network retry, reuse it. On 409 `duplicate_request`, attach to `details.runId` instead of showing an error.
- **Routing.** Route every event by the stream it arrived on. `started` now carries `id`, `sessionId` (null for a new chat), `projectId` and `kind`. The `session` event gives the chat ID for a new chat. Never apply stream events to whichever chat is visible.
- **Ctrl+N** stays enabled during runs: `POST /api/sessions` succeeds unless an exclusive operation is in progress (409 `busy`, retry). The new chat's composer is idle; sending starts an independent run.
- **Composer in a chat with a run.** Sending in the same chat is guidance or steering (`POST /api/steer { id: thatRunId }`) as today. A regular send to a running chat returns 409 `session_busy`; keep the existing steer UX for the owning chat. Other chats are unaffected.
- **Limits.** 429 `run_limit` with `details: { limit, active }`: show "Up to {limit} conversations can run at once. Stop one or wait." next to the composer. Do not queue automatically.
- **Stop.** The Stop button posts `{ id: runId }` for that chat's run only. The response now includes `id` and `sessionId`.
- **Approvals.** `approval` events carry `runId`. Show them in the owning chat, and give other chats with pending approvals a badge (`GET /api/runs` → `pendingApprovals`). Include `runId` in `POST /api/approval`. 409 `approval_expired` means the card is stale; remove it.
- **Sidebar.** Show a running indicator for every chat whose `sessionId` appears in `GET /api/runs`. Call it on load and reload to reattach. Streams themselves cannot be reattached; show "Running…" until the transcript refreshes after the run.
- **Browser.** When `started.browser.available` is false with the "Another conversation is using the workbench browser" reason, show it inline. The run continues without browser tools.
- **Disabled actions.** Fork, revert, inject, compact, archive, delete, model, permission and reasoning changes, variants and runtime switch are disabled only for the chat with a run. 409 `session_busy` carries the reason. Window-wide settings (plugins, memory, hooks, capability toggles, project settings) stay disabled while any run is active (409 `busy`). Skill switches and edits through `/api/skills`, artifacts and memory-draft decisions do not wait for runs (see the next section).
- **Project switching** is allowed during runs. Runs keep going in their own project. Keep their indicators in the project list.

### Global MCP servers

- Each `bootstrap.mcp[]` entry has `scope`: `global` (label "All projects"), `project` (legacy, label "This project only") or `config` (label "penguin.json"). Allow edit and remove for `global` and `project`, as today with `custom`.
- `enabledInProject` and `projectOptIn` drive a per-project switch: "Enabled in this project". It toggles through `PATCH /api/capabilities { runtime: "penguin", id: "mcp:<name>", enabled }` (also `runtime: "antigravity"` for shared servers). After it changes, refresh bootstrap.
- A newly added server is enabled for the open project only. Explain this in the add dialog: "Available in all projects; enabled here. Enable it in other projects from their settings."
- OAuth status is per server and profile. Connecting once applies to every project where the server is enabled.

### Turn limits

- Replace the fixed notice with one driven by `result.limit` (the last `result` event):
  - `kind: "turns", source: "application"`: "Reached the turn limit ({maxTurns} turns). Continue?" with a Continue button that sends `/continue`. If `skippedToolCalls > 0`, add "{n} proposed actions were not run."
  - `kind: "turns", source: "provider"`: "{runtime name} reached its own turn limit." with Continue.
  - `kind: "output"`: the existing truncation notice with Continue.
  - `kind: "context"`: "This conversation is too long for the model's context window." Show `/compact`, Fork and New chat actions, and no Continue.
- `turn_limit` events with `action: "continued"` can show a quiet status: "Continued automatically ({autoContinued}/{autoContinueLimit})".
- Settings: add "Automatic continuations" (0–10, default 0) next to the turn limit. Save it as `autoContinue` (a string) in the `defaults` preference update and read it from `bootstrap.defaults.autoContinue`.

## Artifacts, global skills and Memory Drafts (Astra)

Backend contracts: `ARTIFACTS_CONTRACT.md`, `SKILLS_CONTRACT.md` and
`MEMORY_DRAFTS_CONTRACT.md`; new workbench stream events are in
`WORKBENCH_CONTRACT.md`. All changes are additive. Error bodies are
`{ error, code, details? }`; branch on `code`, not on the message.

### Artifacts

- **Panel.** Give each conversation an Artifacts panel or tab. Load it with `GET /api/sessions/:id/artifacts` (metadata only); open one with `GET …/artifacts/:artifactId`. Reload the list when a chat opens, because artifacts survive reloads and do not depend on runs.
- **Live updates.**
  - Run stream `artifact` events (`action`, `runId`, `sessionId`, `toolCallId`, `artifact`, `content`): show the artifact as it changes. If it is open, replace its content and bump the shown revision. Route by `sessionId`, as for other run events.
  - Workbench `artifact_changed` events cover changes from elsewhere. Refetch an open artifact when its `revision` differs; close it on `removed`.
- **Tool row.** The tool call is named `artifactWrite`. Render it as "Created artifact {title}" or "Updated artifact {title}" with an Open action. The tool result holds `artifactId`.
- **Rendering.** Markdown is untrusted:
  - show raw HTML as text, with no scripts, iframes or event handlers;
  - links never navigate the app; open them externally;
  - do not load remote images automatically.

  Show `format: "code"` as escaped text. `language` is only a highlighting hint.
- **Save a message.** Add "Save as artifact" to assistant messages: `POST /api/sessions/:id/artifacts { messageId }`. `messageId` is the timeline item `id`. On 400 `invalid_message`, hide the action for that message.
- **Editing.** `PATCH …/:artifactId { title?, content?, baseRevision }`. On 409 `revision_conflict`, keep the user's text and offer "Reload latest" (`details.revision`) or "Copy my edits".
- **Remove.** `DELETE …/:artifactId`, with a confirmation that says the conversation is unchanged.
- **Errors to show.**
  - `content_too_large` and `storage_limit`: "Artifacts are limited to 256 KiB each and 4 MiB per conversation."
  - `artifact_limit`: "This conversation already has 50 artifacts."
  - `title_too_long`: inline field error.
  - `format_unavailable`: not reachable from the UI today.

### Skills

- **One list.** Use `GET /api/skills?projectId=` as the single skills list. Remove skill rows from the capability list (`type: "skill"` in `/api/capabilities`) so no skill has two switches. The capability list keeps plugins, MCP servers and hooks.
- **Row.** Show `name`, `description` and a source badge from `source.kind`:
  - `builtin` → "Built-in"
  - `penguin` → "Yours"
  - `config` → "penguin.json"
  - `plugin` → "Plugin: …"
  - `codex` → "Codex"
  - `codex-system` → "Codex built-in"
  - `agents` → "~/.agents"
  - `system` → "System"
  - `project` → "This project"

  Show `source.path` as a secondary line or tooltip. If `shadows` is non-empty, add "Also defined in: …" (hidden copies are never loaded). If `sameName` is set, show the ID next to the name.
- **Switch.**
  - `PATCH /api/skills/:id { enabled }` when `toggleable` is true. Global skills say "Applies to all projects"; `scope: "project"` says "This project only".
  - When `toggleable` is false:
    - `state: "untrusted"`: show "Trust this project to use its skills";
    - plugin skills: show "Managed by plugin {name}" and link to the plugin.
- **Edit and remove.** Show Edit and Remove only when `editable` and `removable` are true. Edit with `PUT /api/skills/:id { name, description, instructions, tags, revision }`, sending the `revision` from the GET. Remove with `DELETE /api/skills/:id?revision=`.
  - Other sources show a read-only view of `instructions` from `GET /api/skills/:id`, with the note "Managed by {source.label}". A 403 `skill_protected` means the list is stale; refresh it.
- **Create.** `POST /api/skills { name, description, instructions, tags }`. On 409 `skill_exists`, ask for another ID (the `id` field). Import still uses `POST /api/skills/import`.
- **Detail.** `state` and `reason` describe the open project for Penguin runs:
  - `reason: "user"`: "Turned off";
  - `"default_disabled"`: "Off by default";
  - `"conflict"`: "Conflicts with another capability".
- **Timing.** Changes apply to the next run; say so when a run is active. `/api/skills` routes do not wait for runs; a 409 `busy` only means another short write is in progress, so retry.
- **Upgrade note.** After upgrading, skills the user had turned off in any project stay off everywhere. Removed built-ins stay off rather than disappearing. No UI action is needed.

### Memory Drafts

- **Badge.** Show a "Memory drafts" badge with the pending count from `GET /api/memory/drafts?projectId=&status=pending` (`pending`). Refresh it on:
  - the run stream `memory_draft` event (`duplicate: true` means nothing new);
  - the workbench `memory_draft_changed` event;
  - a project switch.
- **Review list.** Each draft shows `title`, `reason`, the proposing conversation (`origin.sessionId`, linkable), `createdAt`, and the Markdown `content`, rendered like an artifact. The actions are **Accept** and **Dismiss**. Do not use "Remove" or "Delete".
- **Accept** opens a small confirm with an editable filename (default: the title as `title-words.md`) and optionally editable content. `POST /api/memory/drafts/:id/accept { projectId, name?, content? }`:
  - 200: show "Saved to project memory as {note.name}" and link to the memory note.
  - 409 `memory_conflict`: "A note named {details.name} already exists." Prefill `details.suggestion` and let the user retry. The existing note is untouched.
  - 409 `workspace_changed` or `workspace_missing`, or a draft with `stale: true`: disable Accept and say "Proposed for this project's previous folder." Dismiss stays available.
  - 409 `desktop_required`: hide Accept outside the installed app.
- **Dismiss.** `POST /api/memory/drafts/:id/dismiss { projectId }`. No confirmation is needed: nothing is deleted, and the agent will not suggest it again for 90 days. Move the draft to a collapsed "Dismissed" section, using `status=dismissed`.
- **In chat.** The tool row `proposeMemory` reads "Suggested a memory note: {title}" with a "Review" link to the drafts list. The agent cannot accept its own drafts; there is no tool for that.
- **Accepted drafts** stay in an "Accepted" section with `acceptedAs.name`.
