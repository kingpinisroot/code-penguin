# Frontend handoff: Code Penguin 0.2.0

This document describes the backend contract for Sol's desktop integration. The current renderer remains in place; this round adds backend APIs and persistence for the next renderer.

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

Appearance preferences are persisted in Electron user data and returned by `/api/bootstrap` as `{ theme, accent, systemColor }`. `PUT /api/preferences` accepts partial updates such as `{ kind: "appearance", systemColor: "ocean" }`; fields remain independent.

- `theme`: `system`, `light`, `dark`
- `accent`: `green`, `blue`, `purple`, `orange`, `rose`
- `systemColor`: `penguin`, `slate`, `ocean`, `sand`

Apply these in the renderer independently (for example `data-theme`, `data-accent`, and `data-system-color`). Existing preferences without `systemColor` default to `penguin`.

`GET /api/plugins` and `bootstrap.plugins` retain the existing built-in, MCP, skill and agent entries, and append Penguin plugins with `kind: "penguin"`. MCP server entries remain a separate integration type.

## Existing desktop patterns

Keep the current vanilla JavaScript helpers and authenticated `request()`/`stream()` transport in `src/desktop/app.js`. Source picker APIs are in `preload.cjs`; encrypted credential storage stays in `electron.mjs`. The backend still uses existing permission, approval and sandbox flows for tools.

## Conversation forks and branches

Session `events` are append-only and their zero-based array positions are the selection keys. `GET /api/sessions/:id` includes the persisted `events`, session lineage (`parentSessionId`, `branchType`, `branchFromEventIndex`) and a normalized `tokenUsage` object.

- `POST /api/sessions/:id/fork` with `{ eventIndex, title? }` creates a standalone fork through that user or assistant message. The backend asks the currently configured provider (or the source chat's last reported provider/model) to summarize the selected prefix. The new session contains one user hand-off message and copies the source project's ID and conversation attachments; it does not copy the old transcript or old usage. Project sources and project memory remain available through the inherited project. A prefix larger than 256 KiB is rejected with 413 so no part of the selected transcript is silently omitted.
- `POST /api/sessions/:id/edit` with `{ eventIndex, content, title? }` accepts only a user message. It creates a new session with the history before that message and the edited text; the source chat remains unchanged.
- `POST /api/sessions/:id/regenerate` with `{ eventIndex, title? }` accepts only an assistant message. It creates a new session with the event history before that answer, including the preceding user message.

Edit and regenerate return `{ id, projectId, parentSessionId, branchType, branchFromEventIndex, messages, continueSession: true, ... }`. To run the branch without adding another user prompt, call `POST /api/run` with `{ session: id, projectId, prompt: "", continueSession: true }`. Fork returns `continueSession: false`; the next ordinary `/api/run` prompt starts that new chat. A branch's session ID is its identity; never update the source session in place.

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

Version bounds are inclusive `X.Y.Z` values. Supported permission identifiers are `tools.register`, `commands.register`, `hooks.register`, `ui.register`, `filesystem.read`, `filesystem.write`, `network` and `shell.execute`. Contribution declarations are metadata for future extension points; this release does not load or execute plugin code.

- `POST /api/plugins/install` with `{ path }` copies a local plugin directory into the registry. It rejects symlinks, packages over 25 MiB or 2,000 directory entries, and duplicate IDs. New plugins start disabled with no granted permissions.
- `PUT /api/plugins/:id/permissions` with `{ granted: [...] }` records a subset of the manifest's requested permissions. Enabling requires all declared permissions to be granted.
- `PATCH /api/plugins/:id` with `{ enabled: true|false }` activates or deactivates the registry entry. An incompatible plugin cannot be activated.
- `DELETE /api/plugins/:id` removes the installed copy and registry entry; the original installation source is not modified.
- `GET /api/plugins/:id` reads one entry. `GET /api/plugins` and `bootstrap.plugins` include registry metadata, compatibility, permissions and declared contributions.

MCP remains the existing external-server integration and is not installed or activated through the Penguin plugin registry. Plugin lifecycle and permission state are persisted in the Penguin home, separate from Electron appearance/provider preferences.
