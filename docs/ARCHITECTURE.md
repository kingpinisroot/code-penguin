# Code Penguin architecture

Code Penguin is a single-process, terminal-first agent harness. TypeScript is
bundled by esbuild into one dependency-free ESM file (`dist/penguin.mjs`);
`bin/penguin.js` is the installed launcher. Runtime dependencies are zero.

## Request flow

```text
argv / REPL
   │
   ├─ parseArgs ── cli command ── loadConfig (defaults → user → project → profile → env → flags)
   │                              ├─ PermissionEngine
   │                              ├─ SandboxManager
   │                              ├─ HookManager
   │                              ├─ Session / Checkpoint store
   │                              └─ provider route (primary → ordered fallbacks)
   │
   └─ runAgentLoop
        provider.chat(messages, tool schemas)
          │
          ├─ no tool calls → final answer
          └─ tool calls → pre_tool hook
                          → permission decision / approval callback
                          → built-in path validation
                          → executeTool or MCP call
                          → post_tool hook
                          → tool result message → next provider turn
```

The loop owns turn limiting, abort handling, message compaction, usage totals,
session persistence (`onMessage`), UI events, and the final result. It is
provider-agnostic: tests inject a deterministic provider, production resolves one
from configuration.

## Desktop turn flow

The desktop server resolves the runtime from the request and saved session.
The descriptor supplies model discovery, capability ownership, MCP routing,
steering and session features. The request planner validates the workspace,
preset and model selection. Only active connections can unlock credentials.

Penguin and the four external adapters (`codex`, `antigravity`, `opencode`,
`claude`) implement `AgentRuntime.run`. Penguin delegates to the CLI
and its existing loop, tool security and transactional response variants.
Codex owns App Server threads, Antigravity and OpenCode own ACP sessions, and
Claude Code owns the session of its CLI. The shared
desktop mirror translates normalized session, text, reasoning, activity,
usage and terminal events into the existing NDJSON stream. Native commits
are forwarded with their real event indexes. The mirror writes vendor
transcripts to the same session store while holding the same session lease.

The canonical JSONL transcript spans runtime segments. The header indexes
`runtimeSegments` with `runtime`, `threadId`, `startEventIndex` and `label`.
The store rebuilds this index from segment metadata events on write. Indexes
are zero-based and exclude the header. Legacy vendor links resolve as one
segment starting at zero. A plain native chat uses its own ID as the thread
ID. The desktop response strips private identifiers without shifting indexes.

A runtime switch holds the session run lease. The planner checks the workspace,
model, permissions and allowed MCP servers. The destination receives a bounded
text summary of selected events. Vendor adapters initialize a new resumable
thread and acknowledge the summary under Read Only. The store commits the
visible handoff and updated segment list together via one atomic replacement.
If the transcript changed before commit, the switch fails. Native replay starts
at the active boundary and converts the handoff to user-level context. Earlier
tool protocols stay in the transcript. Only the goal crosses the settings
boundary automatically, with permissions resolved again for the destination.

See [Desktop runtimes](RUNTIMES.md) for wire formats, recovery and trust boundaries.

### Composer attachments

Every attachment reaches a run as an absolute path that `normalizeSources` in
`src/desktop/projects-api-projects.ts` resolves (real path, regular file or folder, at most 16
per message). Every file type is accepted. The renderer never sends file bytes with a message.

- **Dropped files and folders.** `penguinDesktop.getPathForFile(file)` and
  `getPathsForFiles(files)` in `src/electron/preload.ts` (built to
  `dist/electron/preload.cjs`) return the paths Electron's
  `webUtils.getPathForFile` reports. The composer checks them with
  `POST /api/attachments` like picker selections.
- **Pasted images.** `penguinDesktop.readClipboardImage()` asks the main
  process to store the clipboard's PNG. It handles one call at a time, pauses
  500 ms after each and answers `busy` in between. Browser clients send
  `POST /api/attachments/pasted-image` with `{ dataUrl }`. Both store the
  image through `src/desktop/pasted-images.ts`. Accepted types are PNG, JPEG,
  GIF and WebP. The image must be nonempty and at most 10 MiB, and its
  signature must match its declared type. PNGs over 24 megapixels are refused
  from their header, without decoding. The endpoint takes 32 requests per minute
  and process, then answers 429 `pasted_image_rate_limited`. Each image becomes a new `0600` file in
  `$XDG_CACHE_HOME/code-penguin/pasted-images` (default
  `~/.cache/code-penguin/pasted-images`, mode `0700`). That directory is outside
  `PENGUIN_HOME` and `~/.config`, so the sandbox deny list does not drop these
  attachments. Inside the directory, `normalizeSources` accepts only stored image
  files of the allowed name, size and type. The model receives images up to
  5 MiB inline (`src/llm/images.ts`). Larger ones stay attached by path only.
- **Files from outside the workspace.** The native runtime reads them in place
  through its source tools. External runtimes work inside the workspace only,
  and their permission checks and sandboxes stay that way. Their turn gets a
  copy instead, also under Read Only (`src/sessions/attachment-copies.ts`):
  `.penguin/attachments/<session>/<version>/<name>`, in a folder whose own
  `.gitignore` hides it from Git. The prompt names the copies as such, and the
  chat keeps the original path. A later turn finds the same copy again,
  including the agent's changes, until the original's size or modification time
  changes. An original that is gone is left out. Protected files, files with
  several hard links, folders from outside the workspace and files over 1 GiB
  are refused by name. Like other files of the workspace, the copies are
  readable for every chat that works in it. Deleting the chat deletes its
  copies. In a worktree they count as ignored files, so removing the worktree
  asks first. External runtimes get a message's images inline only with that
  message, because their thread keeps them. After a turn that did not complete,
  they are sent again. A handoff to another runtime shares text only, so attach
  an image again there.
- **Cleanup.** `POST /api/attachments/pasted-image/discard` with `{ path }`
  deletes an unsent pasted image. It acts only on stored files in that
  directory. A run that accepts an image, or a conversation that saves it,
  makes the file read-only (`0400`). Discard refuses such files, also after a
  restart. This check is best-effort for drafts: the server does not know
  which window holds an unsent image, so any client with the API token can
  discard one if it knows the path. Images expire after 14 days once used and
  after 3 days otherwise. At most 200 files and 500 MiB are kept, and the oldest
  go first, used or not. The server prunes at startup and after each paste.
- **Queued follow-ups.** Guidance (`POST /api/steer`) is text only and answers
  `guidance_attachments_unsupported` when a request includes attachments. A
  follow-up queued for after the run keeps its attachments in the composer.
  It sends them with the next `POST /api/run` (`attachments`), with the same
  limits as any other message.

## Desktop run recovery, approvals and trust

Each desktop run streams through a per-run event log (`RunEventLog` in
`src/desktop/run-registry.ts`). Every NDJSON line carries a sequence number
`seq`; the log keeps a bounded copy (5,000 events or 8 MiB, oldest dropped
first) and writes each event to every attached stream. When a run's last
stream closes after `started`, the run is *detached*: it keeps going for
`detachGraceMs` (default 120 s, `startDesktop({ detachGraceMs: 0 })` restores
the old stop-on-close behaviour) and stops unless a client reattaches with
`GET /api/runs/:id/events?after=<seq>`. Closing the window or the server still
stops every run; Electron asks before closing while runs are active.

Open approvals are kept per run as redacted copies (`PendingApproval`):
secret-looking keys, the run's own credentials and every environment or header
value are removed, and payloads are bounded (`redactPayload` in
`src/sessions/index.ts`). Only the live `approval` event on the stream that was
open when the request arrived carries the original arguments; the replay log,
`GET /api/approvals` and re-delivery use the redacted copy. Nothing about a
pending approval is written to disk. The 5-minute auto-deny is unchanged and
every approval carries `createdAt`/`expiresAt`. Each approval also carries a
redacted `risk` descriptor (`approvalRisk` in `src/desktop/approval-cache.ts`):
a presentation heuristic built from the redacted arguments, never an input to
the permission engine. `POST /api/approval` accepts `instruction` with a denial;
the note becomes steering guidance for the same run (see docs/RUNTIMES.md).

"Allow for this run" is remembered in memory by that run only
(`src/desktop/approval-run-cache.ts`) and forgotten when it ends.
`GET /api/approvals/cache` lists what active runs remember, with redacted
labels. `POST /api/approvals/cache/clear` takes it back for one entry, a run, a
chat, a project or all of them; the scope is required. No route adds an entry.
A stopped run or helper is refused before the remembered approvals are read.
`src/desktop/REQUEST_DOCK_CONTRACT.md` describes these routes and the state
behind the request dock and the approval inbox.

A new request never takes the focus. While one waits in the open chat, the
permission shortcut (Shift+Tab by default) moves the focus from the composer to
its Deny button, never to Allow. Allow stays off for half a second after that.

Run summaries (`GET /api/runs`, `GET /api/runs/:id`) carry `telemetry` once a
model response reported usage: token counters summed from the run's
`model_usage` events, the latest context occupancy, and a cost only when
user-configured prices priced at least one response.

The Electron shell adds a tray icon (where the desktop has a status area) with
open-window, run and approval counts, per-run focus, stop-all and quit. With a
tray, the close guard offers "Hide to tray" so runs continue; quitting from the
tray asks first while runs are active and then stops them through the same
bounded shutdown as any quit. Notification and tray clicks focus the window and
send `desktop:focus-run` (`onFocusRun` in `src/electron/preload.ts`).

Settings → Notifications controls desktop alerts for waiting approvals and
finished or failed runs across all projects. Only approvals can play a sound.
The server checks the profile before each alert and excludes request arguments.
Electron shows alerts only when the window is unfocused. System settings can
still block alerts or sounds.

`GET /api/threads` filters server-side: `q` (or `query`), `pinned`, `unread`,
`parent` (or `parentSessionId`), `archived` (`exclude`, `include`, `only`, or
`true`/`false`), `projectId`, `sort` (`updated`, `created`), `limit` and
`cursor` (see `validatePageOptions` in `src/sessions/threads.ts`).

`GET /api/search?q=&projectId=&kinds=&limit=` is the unified search of one
project (`src/desktop/search.ts`). `kinds` is a comma list of `threads`,
`messages`, `files`, `commands`, `settings` and `integrations` (default: all, in that
order); `limit` (1-50, default 8) bounds each group; `q` holds at most 200
characters without control characters. `allProjects=1` (or `true`) widens the
`threads` group to all projects and changes no other group, so send it with
`kinds=threads`. It then matches redacted titles only: no tags, previews or IDs
are searched, no `snippet` is returned, `payload.projectId` is the project the
chat belongs to (`summary.projectId`), and chats of removed projects are left
out. The response is
`{ query, projectId, groups: [{ kind, items: [{ id, label, sublabel?, icon?, snippet?, payload }], total, truncated, error? }], truncated }`.
Threads are ranked from header fields only (title, tags, stored previews, ID;
`searchThreads` in `src/sessions/threads.ts`), archived ones lower, with a
redacted `snippet` when a preview matched; an empty query lists recent threads.
Messages search the text of user and agent messages of the project's chats
(`searchThreadContent`), from 3 characters on and for at most 1.5 s: one item
per chat with its best redacted excerpt as `snippet`, the sublabel `You` or
`Agent` (plus the number of matching messages), and `payload.eventIndex`.
Files are workspace-relative names from the same sandbox-filtered listing as
file mentions; a query that leaves the project (absolute, `~` or `..`) and an
empty query return no files, and no file content is read. Commands come from
the command catalog, settings from a static catalog of sections and field
anchors, integrations from the status model (see docs/RUNTIMES.md). A source
that fails returns its group with `error: "unavailable"`. Icons are
`index.html` symbol IDs (`i-…`) or served `/api/plugins/icon` URLs. Payloads
use the view-state field names (`view`, `chatId`, `settingsSection`,
`workbenchTab`, `filePath`) where they navigate.

`GET`/`PUT /api/view-state?projectId=` reads and replaces the remembered view
of a project (default: the active one; unknown project 404):
`{ projectId, view, chatId, settingsSection, workbenchTab, filePath, updatedAt, layout? }`.
`view`, `settingsSection` and `workbenchTab` are lower-case tokens
(`[a-z][a-z0-9-]{0,47}`), `chatId` a session ID, `filePath` a
workspace-relative path (absolute paths and `.`/`..` segments are 400
`invalid_parameter`); every field may be `null`, unknown fields are dropped and
the server sets `updatedAt`. The optional `layout` holds the workbench slots and
sizes (`ViewState.layout`, see `src/desktop/WORKBENCH_CONTRACT.md`). A `PUT`
without `layout` keeps the stored one, `null` removes it and a malformed one is
400 `invalid_parameter` (`parameter: "layout"`). The response has no `layout`
while none is stored. `GET`/`PATCH /api/onboarding` reads and updates
the global first-run checklist `{ completedSteps, dismissed, completedAt?, updatedAt?, steps }`;
`PATCH` accepts `completedSteps` (replace), `addSteps`, `removeSteps` (up to 32
step IDs, same token format), `dismissed` and `completed` (true records
`completedAt` once, false clears it). `steps` lists the suggested IDs
(`project`, `model`, `trust`, `permissions`, `first-message`).
With `?detect=1` (GET or PATCH) the response adds progress derived from real
state: `{ detectedSteps, effectiveSteps, remainingSteps, complete, firstRun }`.
`detectedSteps` are the suggested steps found done: `project` (a project other
than the scratch workspace exists), `model` (the selected model is usable, or a
saved provider lists an enabled model), `trust` (the active, non-scratch project is
trusted), `permissions` (a permission preset or mode was chosen),
`first-message` (a bounded scan of the 64 newest session files' first 64 KiB
finds a user message). Detection only adds: `effectiveSteps` is the stored
`completedSteps` followed by detected steps not stored yet, and explicit
`completed`/`dismissed` always win. `firstRun` is true while no project other
than the scratch workspace exists and onboarding is neither completed nor
dismissed. Without `?detect=1` the shape is unchanged.
`GET /api/bootstrap` includes `viewState` (the active project's, or `null`),
`onboarding` (the stored checklist, unchanged), `onboardingProgress` (the
derived progress above) and `firstRun`; the scratch project carries
`scratch: true` in `projects`. Electron passes its scratch folder
(`~/.local/share/code-penguin/workspaces/scratch`) as `startDesktop({ scratchWorkspace })`;
it stays a usable project, it is just never counted as a chosen one. The
checklist and view states live in `PENGUIN_HOME/desktop-ui-state.json`
(owner-only, replaced atomically under a file lock, at most 256 projects with
the least recently updated dropped first); a missing or damaged file reads as
empty.

In Add provider or Edit provider, choose **Fetch models** to search the endpoint's
model list, then **Use N models** to apply your selection. Manually entered IDs
that the endpoint did not return stay in the list. See the [provider discovery contract](../src/desktop/PROVIDERS_CONTRACT.md).

`POST /api/providers/:id/test` (saved `profile-…` providers; optional body
`{ model }`) checks a connection by listing the provider's models with the
saved key, within 45 s, and persists nothing (`POST
/api/providers/:id/models/refresh` is the variant that saves the list). It
answers 200 with `{ ok: true, id, models, durationMs, model?, modelAvailable? }`
or `{ ok: false, id, error, durationMs, code?, httpStatus? }` (`code`:
`timeout`, `unauthorized` for HTTP 401/403, `http_error`); errors are redacted
and the key never appears in the response. Unknown provider 404, invalid
`model` 400 `invalid_parameter`, no desktop preferences 409.

The workbench browser's native view takes viewport-relative CSS-pixel bounds
from the renderer (`penguinDesktop.browser.show/setBounds`); the main process
only clamps them to the window and applies the zoom factor, so any renderer
element (the workbench browser panel or a docked activity panel) can host it
as long as the renderer measures that element and hides the view while it is
covered.

Project trust is a persistent, revocable list of folders in
`PENGUIN_HOME/trusted-projects.json` (owner-only, atomically replaced; see
`projectTrust` and `setProjectTrust` in `src/config/index.ts`). A workspace is
trusted when its real path is a listed folder or lies inside one. A missing or
damaged file trusts nothing. `PENGUIN_TRUST_PROJECT=1` and the launcher's
`trustProject` option still trust every workspace and cannot be revoked from
the app. Granting trust over HTTP needs `confirm: true`; the root and home
folders cannot be trusted. An already-running agent keeps its current access, while
every external CLI or model list started afterwards reads the current trust. External runtimes get the same decision as
`trusted` with every turn and model list (`src/runtime/agent.ts`); an adapter
that receives none treats the project as untrusted.

The list says which folder is trusted, `src/config/trust-review.ts` with which
content. `project-control.ts` fingerprints the project's control files (settings,
hooks, skills, MCP servers of Penguin and every CLI); an owner-only record per
folder in `PENGUIN_HOME/trust-reviews` holds the approved fingerprint. The desktop
asks two questions: `trustFor` is the folder's trust, for what the user does by hand
(Git panel, worktrees); `settingsTrusted` also needs the approved content and decides
what applies to an agent. `assertReviewed` refuses to start one while they differ: in
`planRun`, a runtime switch, an external AI review, each external delegate and each
turn with background results. `loadConfig` then gets the settings as
`heldProjectSettings`, which only tighten (`project-limits.ts`). The user-visible
rules and limits are in [Desktop runtimes](RUNTIMES.md#when-a-trusted-project-changes).

## Turn checkpoints

A turn checkpoint holds the files one conversation turn changed, as they were
before the turn. `TurnCheckpointRecorder` and `TurnCheckpointStore` in
`src/desktop/workbench.ts` record and restore them. They are separate from
`penguin checkpoint` (`src/checkpoints/`), which captures a whole workspace.

**Recording.** The recorder wraps the native runtime of desktop chat runs. On
`tool_start` of `writeFile`, `editFile` and `applyPatch` (the tools that report
`changes` artifacts) it reads every target before the tool runs. After an
approval wait it reads them again. When the call ends it compares. The first
state seen in a turn is the turn's "before". The state when the turn ends is
its "after", so later shell or helper edits to a recorded file are included,
and so are your own edits to it during the turn. Files that end the turn
unchanged are dropped. No tool is run again, and a recording error never
affects the run.

A turn begins with a user message or delivered guidance; `turnId` matches the
stream and timeline. Continuing or regenerating a turn adds a separate
checkpoint with the same `turnId`. Not recorded: files only shell commands, MCP
tools or helper agents changed, external runtimes, and `/api/tool` calls.

**Restoring.** `POST /api/checkpoints/:id/restore` returns files to their state
**before** the turn, including permission bits. Files the turn created are
removed; folders stay. It works on a file only while the file still holds what
the turn left, so it never overwrites later work. To go back several turns,
restore the newest checkpoint first. Every path is resolved inside the
workspace again, checked against the current sandbox deny list and refused if
any component is a symlink. Writes are atomic and check the target's identity.
The conversation must be idle; its run lease is held meanwhile.

A restore that changed at least one file appends a `meta` event with
`checkpointRestore: { checkpointId, turnId, eventIndex, restored, restoredCount, skipped, skippedCount }`.
Earlier events and their indexes stay as they are, and the record survives
message edits. The model does not see it: tell the agent if the next turn
depends on restored files.

**Storage.** `PENGUIN_HOME/turn-checkpoints/<sessionId>/<checkpointId>/` holds
`manifest.json` and `files/<sha256>` (directories `0700`, files `0600`, written
to a temporary file and renamed, the manifest last). Snapshots are unredacted
so they can be restored. Files the sandbox denies are never read. Hashes are
checked before a snapshot is used. The folder is deleted with its conversation.
While a checkpoint is open its folder carries an `.active` marker naming the
capturing process; pruning skips it and reserves quota for it. Reads during a
single tool call are capped at 16 MiB in total: larger files are recorded with
`size_limit` and cannot be undone from that checkpoint.

| Limit (`CHECKPOINT_LIMITS`) | Value |
| --- | --- |
| Checkpoints per conversation / in total | 50 / 1,000 |
| Snapshot bytes in total / per checkpoint | 512 MiB / 64 MiB |
| Largest file | 10 MiB |
| Files per checkpoint | 200 (more are counted in `omittedFiles`, with `truncated: true`) |
| Age | 30 days |
| Diff source / diff per file / diffs per response | 1 MiB / 64 KiB / 256 KiB |

Cleanup runs at startup, before a turn's first snapshot and after each run. It
removes expired and incomplete checkpoints and those of deleted conversations,
then the oldest until the limits hold, with room reserved for running turns.

| Request | Response |
| --- | --- |
| `GET /api/sessions/:id/checkpoints` | `{ checkpoints }`, newest last. Each has `id`, `sessionId`, `turnId`, `eventIndex`, `createdAt`, `files: [{ path, status, additions, deletions, binary?, restorable, reason? }]`, `totals: { files, additions, deletions }`, `truncated?`, `omittedFiles?` and `superseded?` (the turn's user message was edited or replaced since). Counts are net over the turn. |
| `GET /api/checkpoints/:id` | `{ checkpoint, files }`; each file adds a redacted unified `diff`. A cut diff has `truncated: true` and ends with `[diff truncated: N bytes omitted]`. A file without a diff has `omitted` (`binary`, `too_large`, `diff_limit`, `unavailable`) and a bracketed note as `diff`. |
| `POST /api/checkpoints/:id/restore` | Body `{ confirm: true, paths? }` (default: every file). `{ restored, skipped: [{ path, reason }], session }`. Reasons: `already_restored`, `changed_since`, `unsafe_path`, `snapshot_missing`, `write_failed`, and the file's `reason`: `too_large`, `size_limit` (checkpoint full), `unreadable`, `not_captured`. |

Errors: 404 `checkpoint_not_found` (unknown or expired); 400
`confirmation_required`, `invalid_parameter` or `path_not_in_checkpoint`
(nothing restored); 409 `session_busy`, `busy`, `workspace_changed` (the chat now
uses another folder) or `restore_conflict` (no file could be restored;
`details.skipped` says why); 500 `audit_failed` (files were restored, as
`details` lists, but the record could not be saved).

## Modules

| Module | Responsibility |
| --- | --- |
| `src/cli.ts` | Commands, argument parsing, layered config, approvals, REPL, JSON mode |
| `src/application/` | What the CLI, the terminal UI and the desktop share around a chat: the run lease, how a run ended, saved access limits, provider selection, session actions, and the terminal UI's backend host |
| `src/core/loop.ts` | Agent loop, history validation, compaction, permission/sandbox integration |
| `src/llm/provider.ts` | Normalized messages/tool calls/responses and provider contract |
| `src/llm/openaiCompatible.ts` | OpenAI-compatible HTTP provider, retries, redacted errors |
| `src/llm/anthropic.ts` | Anthropic Messages provider |
| `src/llm/routing.ts` | Per-turn provider fallback and transport retry policy |
| `src/electron/` | Electron main process (window, tray, embedded browser, IPC, encrypted preferences) and preload, bundled to `dist/electron/` |
| `src/desktop/providers.ts` | Desktop provider profiles, migration, and endpoint resolution |
| `src/desktop/artifact-capture.ts` | Keeps documents and code a chat run produced as conversation artifacts |
| `src/desktop/agent-tools.ts` | `artifactWrite` and `proposeMemory` for every runtime's lead agent; drafts need the user's acceptance |
| `src/tools/` | Built-in tools, safe paths, atomic writes, patches, bounded output |
| `src/permissions/` | Rule matching and dangerous bash classification |
| `src/sandbox/` | Immutable execution policy, provider contract, runtime grants, and Bubblewrap enforcement |
| `src/runtime/` | Runtime registry, adapters, capability resolution, vendor RPC and versioned prompt layers |
| `src/config/` | Schema, deep merge, layering, validation, durable settings |
| `src/sessions/` | Bounded JSONL transcripts, resume/export/delete |
| `src/checkpoints/` | Private bounded snapshots, completeness tracking, and exact-ID rewind |
| `src/memory/` | Project/user `PENGUIN.md` and `AGENTS.md` loading (git root to workspace, touched folders, `CLAUDE.md`/`GEMINI.md` fallback) |
| `src/hooks/` | Lifecycle shell hooks with fail-closed timeout handling |
| `src/mcp/` | JSON-RPC MCP clients (stdio and HTTP) and namespaced tools |
| `src/subagents/` | Isolated helper loops with bounded parallel execution |
| `src/plugins/` | Local extension installation, grants, Claude Markdown compatibility and native hooks |
| `src/desktop/` | Local authenticated API, persistent chat workbench and native settings interfaces |
| `src/desktop/workbench.ts` | Workspace files, Git status and diffs, turn checkpoints with diff and restore |
| `src/desktop/request-dock-state.ts` | What a chat waits for from its user, in which order, and how each request ended |
| `src/desktop/approval-run-cache.ts`, `approval-cache-api.ts` | "Allow for this run" approvals of a run, and the routes that list and clear them |
| `src/desktop/theme.ts` | Theme schema, color resolution and contrast audit, shared by server and renderer |
| `src/desktop/catalog.ts` | Theme storage, the bundled local catalog and their routes |
| `src/desktop/pasted-images.ts` | Pasted composer images: validation, private storage, discard and expiry |
| `src/dictation/` | Voice input: verified model download and the local speech process ([Voice input](VOICE_INPUT.md)) |
| `src/plan/` | Read-only planning-mode tool policy |
| `src/ui/` | Null/terminal event rendering; status stays on stderr |

## Security invariants

1. **One tool execution path.** Built-in and MCP tools pass hooks, permissions,
   and built-in path validation before execution. Plan mode removes mutating
   tools from the advertised set and rejects them again at execution time.
2. **Path confinement.** File tools resolve paths against the workspace and
   reject paths that leave it or contain symlink components. Writes are atomic
   and patches roll back on a mismatch.
3. **Approval is not bypass.** `--yes` skips the ask prompt but not the
   best-effort dangerous-command denylist. The denylist is heuristic and is not
   an OS security boundary. Plan mode removes Bash. Read-only shell mode uses
   a read-only project mount and continues to apply approval rules to Bash.
4. **Provider credentials have explicit owners.** CLI configuration names
   environment variables. Desktop credentials are encrypted by the system
   keyring and decrypted only for their configured provider or MCP server.
   Protected shells start with a minimal environment. Local MCP servers
   can receive their own configured variables. Session
   transcripts redact common credential shapes and are written with owner-only
   permissions.
5. **Fail closed.** Hook timeouts, hook failures, malformed guard responses,
   invalid matchers, permission errors, and malformed tool arguments deny the
   action instead of silently allowing it.
6. **One process contract.** Bash, stdio MCP, lifecycle and plugin hooks, and
   subagents use the active `SandboxManager` policy and an enforcement provider.
   Bubblewrap is the protected Linux provider; host execution is a separate,
   explicitly selected mode and reports partial enforcement. Missing policy or
   backend never falls through to a direct host spawn.
7. **Bounded resources.** Tool output, command runtime, memory files, session
   records, checkpoints, and model turns have hard limits. Checkpoint rewind
   deletes uncaptured files only when the manifest records a complete,
   nonempty capture. Checkpoints exclude default and configured denied paths.
   Restoring a turn checkpoint needs `confirm: true` and skips files that
   changed since the turn.
8. **Separate network owners.** Bubblewrap controls subprocess networking.
   HTTP MCP uses application `fetch()` and reports application networking as
   partial; `sandbox.network` does not constrain those requests. External MCP
   approval remains a separate explicit setting.
   An MCP tool call may take 5 minutes, or `timeoutMs` of its server in
   `mcpServers` (1000 to 3600000). Progress reports restart that limit, up to one
   hour in total. Handshake, discovery and health checks get 30 seconds. A call
   that runs out of time is cancelled alone; the server and its other calls go on.
9. **No network during install.** `install.sh` packs the local checkout and uses
   a temporary npm cache; the release tarball is installable without npm access.
10. **Repository settings are untrusted.** Hooks, MCP servers, provider routing,
   permission policy, and sandbox policy from `.penguin/settings.json` are
   ignored unless the user opts in with `--trust-project` (or, in the desktop,
   trusts the folder: see "Desktop run recovery, approvals and trust"). Saving
   project settings writes only the presentation-safe subset.

See [Linux sandbox and agent runtime](SANDBOX.md) for active namespaces, mounts,
seccomp, trusted extension boundaries, and the layered prompt contract.

## Provider routing

Desktop profiles store the endpoint and manually editable model IDs. Saving
does not contact the endpoint. **Refresh model list** can append discovered
models to the saved list. OpenAI-compatible endpoints use their `/models`
route. Code Penguin uses the Anthropic Messages adapter for the official API
for explicit `/messages` endpoints, and for DeepSeek's
`https://api.deepseek.com/anthropic`. Discovery uses the configured credential
and follows pagination for Anthropic. Both adapters reject redirects.

Desktop migration preserves saved profile IDs and encrypted keys. Older
profiles with a native protocol on a custom URL keep their adapter. Older
profiles with an implicit URL resolve it from the previous provider defaults
and keep their environment credential source until the endpoint or key changes.

Desktop **Fallback order** saves up to ten provider and model pairs in order.
The CLI accepts the same concept in trusted user configuration under
`model.fallbacks`, with entries such as
`{"provider":"openai","name":"gpt-4o-mini","apiKeyEnv":"OPENAI_API_KEY"}`.
A fallback receives the current request context, including the active
transcript and tool results needed to continue. Only choose providers allowed
to receive that context.

The router retries transient transport and HTTP failures within a provider
and can switch before a turn has emitted content or reasoning. The successful
route stays preferred for subsequent turns in the run. The agent loop runs
tools only after receiving a complete turn and coalesces identical tool IDs
within that turn. It rejects conflicting duplicate IDs. Switching providers does
not rerun a completed tool turn. Partial output can still fail, and distinct
tool IDs can represent separate requests for the same operation.

Environment keys that the configuration does not name are limited by endpoint.
`OPENAI_API_KEY`, `DEEPSEEK_API_KEY` and `ANTHROPIC_API_KEY` go only to their
own vendor's host, or to a loopback server when that vendor's provider is
selected. `OPENAI_BASE_URL` is paired with `OPENAI_API_KEY`. Every other custom
endpoint gets `PENGUIN_API_KEY` or no key; set `model.apiKeyEnv` to send a
different one.

### Model settings

`modelPreferences[<model ID>]` of a desktop provider profile holds what is
saved about one model (`DesktopModelPreference` in `src/desktop/providers.ts`):

| Field | Meaning |
| --- | --- |
| `name`, `contextWindow`, `maxTokens` | Display name and limits entered by the user |
| `enabled` | Only `false` is stored; absent means enabled |
| `pricing` | `{ currency, input, output, cache?: { read?, write? } }`, rates per million tokens, 0 to 1,000,000; `currency` defaults to `USD` |
| `capabilities` | `{ reasoning?, tools?, images?, cache? }` booleans; absent means unknown, never "no" |
| `reasoning` | Configured control: `{ control, levels, reasoningSupported?, toggle? }` |
| `reasoningDefault` | Mode for chats that have not chosen one |
| `discovered` | What the last model list refresh reported: `name`, `contextWindow`, `reasoning`, `capabilities` |

`PUT /api/preferences` with `{ kind: "providerModelSettings", id, model, … }`
changes them. An update with `enabled`, `pricing`, `capabilities`, `reasoning`
or `partial: true` changes only the fields it names; any other update is the
whole settings form, where a missing `name` or `mode` clears that setting.
`null` clears `pricing`, `capabilities` (or one capability) and `reasoning`.
`reasoning` takes `{ supported?, modes?, toggle?, default? }`. Unknown fields
are dropped and invalid values rejected; invalid stored values are dropped when
the preferences load. A model list refresh replaces only `discovered`.

**Disabled models** are left out of pickers, defaults, fallbacks and the models
offered to delegates (`offeredPreferences`). Choosing one is 409
`model_disabled`. Saved defaults move to the provider's first enabled model and
disabled fallbacks are removed; the response then carries `selectionChanges:
{ default?: { from, to }, removedFallbacks? }`. A chat that selected the model
earlier keeps using it: its `GET /api/sessions/:id` has `disabledModel:
{ enabled, status, reason, provider, model, fallback }`, where `fallback` is the
model to switch to, or `null`. `GET /api/bootstrap` and
`GET /api/runtimes/penguin/models` list enabled models; `?includeDisabled=true`
lists all. Bootstrap always names the others in `disabledModels`. Saving a
provider form that omits a disabled model keeps it, unless the form sends
`includeDisabled: true` to state that its list is complete.

Bootstrap providers carry `modelDetails[<model ID>]`, and the runtime model list
the same fields per row: `enabled`, `status` and `reason` in the integration
status vocabulary (`active`, or `off` with `disabled`), limits, `pricing` with
`pricingSource` (`model`, `config` or `null`), `capabilities` with
`capabilitySources`, and `reasoning: { supported, default, modes, toggle?, source }`.
`supported: null` means not reported. `source` is `discovered`, `documented`
(from the provider's API documentation, for hosts whose model list leaves the
options out), `configured` or `unknown`, which includes modes inferred from the
model name. Options the provider states win over configured ones. A model behind
a gateway never inherits the options of the original provider. `toggle: { off, on }` names
the modes to send for a thinking switch. Beside graded effort, "off" is sent as
`thinking.type: disabled` and an effort as the effort parameter alone.

**Reasoning precedence**: the run's or chat's mode, then the model's
`reasoningDefault`, then `model.reasoning` of the configuration, then the
provider. `default` in a chat means the model's default. Every request applies
the default of the model that answers it, so a fallback uses its own.
`GET /api/reasoning` reports `modelDefault`, `resolved`, `resolvedFrom` (`chat`,
`model`, `config`, `provider`), `metadata` and `disabledModel`.

**Prices** are only ever entered by the user; prices in a provider's model list
are ignored. A price on a model wins over `cost.prices` for cost estimates.
Stored run costs know a provider only by its adapter, so when the run's profiles
list one model at different prices that model stays unpriced there.

### Retries

`PROVIDER_RETRY` in `src/llm/routing.ts` is the one retry policy. A failed
request is retried at most five times, waiting about 1, 2, 4, 8 and 15 seconds
with up to 15 % jitter. A `Retry-After` header replaces the backoff, and no
wait exceeds 15 seconds. Only network errors, timeouts, interrupted streams,
408, 429 and 5xx are retried, and only before output was shown. Credential and
invalid-request errors fail at once. After that, a normal chat run starts one
more round (`recovery` event, `provider_backoff`). Stop ends any wait at once.

Both waits are visible in the run stream: `run_status` with `phase: "retry"`
and the `recovery` event carry `attempt`, `maxAttempts`, `delayMs` and
`nextRetryAt` (epoch milliseconds, for a countdown).

### Which model answers

A chat run, its sidechat and its AI review resolve the same way: the chat's
saved provider and model, then the workspace default, then `penguin.json`. A
review never substitutes another provider for a missing one; it returns 409
`chat_model_required`. Chats on an external runtime are reviewed by that
runtime, read-only. See [the review contract](REVIEW_CONTRACT.md).

## Extensions and desktop settings

Settings can be changed while chats run. A run captures its configuration,
capabilities of every runtime, plugins and policy when it starts, so a change
applies to the next run; the response says `appliesFrom: "next_run"`. Writes
wait only for each other. Three things still wait for runs: changing or
removing a project with active runs, uninstalling a plugin an active run
loaded, and changes to the running conversation itself. See
`src/desktop/CONCURRENT_RUNS_CONTRACT.md`.

The local plugin registry supports native command aliases and shell hooks.
Hooks need both `hooks.register` and `shell.execute`, and run under the same
launcher and cancellation policy as user hooks. Each plugin hook can be
switched off per project below the plugin's own switch. `session_start` hooks
may return `additionalContext`. The run's lead agent gets it as delimited,
untrusted prompt text of at most 16,000 characters; a denial still stops the
run and discards the context. Claude Code directories with
`.claude-plugin/plugin.json` can contribute Markdown skills, commands and
agents through the conventional `skills/`, `commands/` and `agents/` paths.
These contributions become available after permission grants and enablement.
Namespaced commands use `/plugin:command`. The catalog also supports
OpenAI plugins with portable `plugin.json` or `.codex-plugin/plugin.json`.
For portable packages, an inline `extensions["com.openai"]` replaces the
Codex overlay. The importer reads skills and supported MCP definitions.
It reports skipped components such as ChatGPT apps and OpenAI hooks.
The catalog is curated from repositories. It does not call the experimental
Codex marketplace API. Installations start disabled with no grants.

Plugin MCP supports stdio and Streamable HTTP. Legacy SSE is reported as
unsupported. Configure servers requiring OAuth separately in MCP settings.
Reinstall a previously imported plugin to pick up executable permissions.

A session uses a JSONL file and an optional rebuildable metadata index.
A single event is appended under the session lock. Edits and batch writes
replace the active log atomically. At 10,000 lines or 25 MiB, the writer
can move older events into up to 16 immutable files in `<id>.history/`.
After that, the existing per-file limits and reasoning pruning apply.
Read sessions with `loadSession` or `readSessionHeader` to include history
and current metadata. Keep the whole sessions directory together for backup.

Subagents inherit the active sandbox, cancellation signal, approval callback,
and parent tool limits. Their definitions can narrow permission mode and
tool access. Native `/plan` and `/review` runs enforce plan mode, including when
regenerating their responses or continuing unfinished work.

Desktop provider defaults and appearance persist in desktop preferences.
The appearance editor stores validated HEX values for background, surface,
text and accent. Its HSB controls edit the same colors. The saved custom
palette applies to the selected light, dark or system mode.

### Themes and the local catalog

A theme is a JSON file with one schema (`parseTheme` in `src/desktop/theme.ts`):

```json
{
  "id": "deep-core", "name": "Deep Core", "appearance": "dark", "author": "Code Penguin",
  "seeds": { "background": "#091a20", "surface": "#10262e", "text": "#e3f1f5", "accent": "#7fd4f0" },
  "overrides": { "sidebar": "#061319", "accent-ink": "#06222a" }
}
```

`author`, `seeds.text` and `overrides` are optional. Overrides accept only the
semantic roles in `THEME_ROLES`. Unknown fields are refused, including `css`:
themes cannot carry styles. The background must suit the `appearance`, and text
on the background and ink on the accent need 4.5:1 as written. Other weak pairs
are repaired for display and listed in `contrast.adjusted`. Themes shipped with
the app must pass without any repair; this is checked when the server loads.

`themeColors` resolves every color, strongest source first: the custom palette,
the applied theme, then the accent, system color and light/dark presets. A
custom palette role also drops the theme overrides that depend on it, and a
custom background of the opposite mode turns the theme off. Density is separate.

With no theme applied, the app uses the `penguin` system color, a navy palette,
and the accent `DEFAULT_ACCENT` (`blue`, shown as Glacier). A saved accent is
kept. The result also has two derived surfaces that are not theme roles: `well`
for sunken areas such as code and inputs, and `project` for the chosen project's
row in the sidebar. Text is checked against `well` like every other surface. The
`--patch*` tokens in `styles/tokens.css` are fixed: they are neither theme roles
nor part of the result, and `parseTheme` refuses them.

Ten themes are bundled from `src/desktop/themes/`. Imported themes are stored
in `PENGUIN_HOME/themes/<id>.json` (folder 0700, files 0600, up to 64 themes of
16 KiB). They are validated on every read, and damaged or linked files are
skipped. The applied ID is `ui.theme` in the user's `penguin.json`; a project
cannot set it. Bootstrap adds `appearance.activeThemeId` and
`appearance.activeTheme` while a theme is applied.

| Route | Result |
| --- | --- |
| `GET /api/themes` | `{ themes, activeThemeId }`; each theme has its definition plus `builtin`, `installed`, `active` and `contrast: { aa, adjusted }` |
| `POST /api/themes/apply { id }` | `{ activeThemeId, theme }`; `id: null` returns to the presets |
| `POST /api/themes/import { data }` | 201 `{ theme, themes, format, notes }`; `data` is a Penguin or T3 Code theme object or its JSON text; 409 `theme_exists` or `theme_limit` |
| `GET /api/themes/:id/export` | the theme file itself |
| `DELETE /api/themes/:id` | `{ id, removed }`; 403 `theme_protected` for bundled themes, 409 `theme_active` for the applied one |

`POST /api/themes/import` accepts Penguin themes unchanged and T3 Code theme
JSON (`version: 1`, `colors`, optional `canvas`/`accent`, `syntax`, `variants`,
`css`, `collection`, `managed`) through `convertThemeInput` in
`src/desktop/theme-convert.ts`. Literal CSS colors (hex, `rgb()`/`rgba()`,
`hsl()`/`hsla()`, `oklch()`, `oklab()`) are converted to six-digit hex with
alpha composited over the background; unsupported colors are dropped with a
note. `css`, `collection`, `managed` and unknown fields are dropped with a
note; themes remain data only. T3 `variants` for the other appearance produce a
second theme with `-light` or `-dark` appended to its ID. Raw input may be up to
256 KiB (T3's file limit; the dropped CSS can be large), while every resulting
Penguin theme is stored and checked within `THEME_LIMITS.bytes` (16 KiB). The
response keeps `theme` as the first (base-appearance) theme and adds `themes`
(all imported themes in order), `format` (`"penguin"` or `"t3"`) and `notes`.
A T3 theme with two variants therefore installs both themes and returns
`themes` with two entries. Conflicts and the installed-theme limit are checked
before either theme is written.

The catalog (`src/desktop/catalog.ts`) is the bundled, read-only
`src/desktop/catalog/index.json` plus the bundled themes. The index is validated
when the server loads, so a bad entry fails at startup. `GET /api/catalog`
returns `{ categories, entries }`. `installed` is derived from current settings
and never stored. Reading the catalog uses no network.

`POST /api/catalog/install { kind, id }` uses an adapter for each kind:

- **theme**: imports the theme if needed and applies it.
- **mcp**: saves a global server through the same name checks and preferences
  store as the MCP settings. No project is granted access; each one opts in.
  Servers that need an API key, a binary or local files are not listed.
- **skill**: saves the bundled instructions as a user skill.
- **plugin**: runs the existing plugin installer. This clones the plugin's
  repository, so it is the only install that uses the network
  (`requiresNetwork: true`). The plugin starts disabled with no permissions.
- **model**: saves nothing. A model needs a provider and usually an API key, so
  the response is `action: "configure"` with the provider name, base URL and
  model ID for the provider form.

## Testing

Tests import TypeScript sources directly through `tsx` and exercise real child
processes for bash, hooks, and MCP. Important suites include:

- CLI end-to-end against a deterministic local HTTP fixture, including sessions,
  approvals, checkpoints, and JSON output (`test/cli/`)
- agent loop permissions, plan mode, abort, compaction, and history validation
- provider wire format against a local HTTP server, including error redaction
- tool traversal/symlink rejection, atomic patch rollback, and command timeout
- JSONL session and checkpoint lifecycle
- installer/release through an isolated prefix and real npm pack/install
- subagent isolation/concurrency and hook fail-closed behavior
