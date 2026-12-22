# Artifacts contract (version 1)

An artifact is a standalone document that belongs to one conversation: a report, plan, specification or code listing that the user keeps beside the chat. Artifacts are stored separately from the transcript, survive reloads, and are listed only through their conversation.

Implementation:
- `src/desktop/artifacts.ts`: limits, validation and the store.
- `src/desktop/artifacts-api.ts`: routes.
- `src/desktop/agent-tools.ts`: the agent's `artifactWrite` tool.
- `src/desktop/artifact-capture.ts`: artifacts kept automatically from a run.
- `src/desktop/server.ts` and `src/desktop/runs-api.ts`: wiring, run events and workbench events.

Tests: `test/desktop/artifacts.test.mjs` and `test/desktop/agent-tools-run.test.mjs`.

## When artifacts are created

1. **By the agent**, with the `artifactWrite` tool. The tool description tells the model to use it only when the user asks for a document or the answer is a substantial deliverable worth keeping, and never to mirror workspace files.
2. **By the user, from an assistant message**: `POST /api/sessions/:id/artifacts` with `{ messageId }`.
3. **By the user, directly**: `POST /api/sessions/:id/artifacts` with a title and content.
4. **Automatically, when a chat run ends** (any runtime, also after a stop or failure). See below.

### Automatic artifacts

When a run returns, its substantial documents and code are kept with `origin.kind: "auto"`:

| Source | Kept |
| --- | --- |
| Fenced code in an answer | Closed fences with a language and at least 20 non-empty lines, or 8 when the block names a file. Diffs, logs, console output and plain text are skipped |
| Fenced Markdown in an answer | At least 8 lines or 400 characters |
| A whole answer | When it starts with a level-1 heading and has at least 1,500 characters |
| Document files the run created in the workspace | `.md`, `.mdx`, `.markdown`, `.txt`, `.rst`, `.adoc`, up to 256 KiB. Dot folders, `node_modules`, build output and paths on the sandbox deny list are skipped |

Source code files are not copied; the Files and Diffs views show them.

- **Bounds.** At most 5 artifacts from answers and 10 files per run. Nothing new is kept once the conversation has 30 artifacts, so explicit ones still fit.
- **Stable IDs.** The ID is derived from the conversation and the file path, block filename or content. A new version of the same file or named block updates the artifact and its `revision`.
- **No duplicates.** Content that is already stored in the conversation is not stored again, whoever created it.
- **The user wins.** An automatic artifact the user edited is never overwritten, and one the user removed is not created again.
- **Failures** never affect the run.

The inline diffs of file-changing tools are "change artifacts" (`WORKBENCH_CONTRACT.md`), a different feature.

## Availability

- `artifactWrite` is offered to native Penguin chat runs in the desktop, including plan mode and regenerated responses.
- External runtimes (Codex, Claude Code, Antigravity, OpenCode) get it beside the delegation tools. They have no approval prompt for it, so a rule that denies it or asks for approval withholds it. Codex keeps tools with its thread: threads started before this version do not have it.
- It is not offered to `/api/tool` requests, helper agents (`task`) or delegates.
- The tool is allowed without approval because it writes only application storage. A permission rule for `artifactWrite` can still deny it or require approval.

## Storage

`<penguinHome>/artifacts/<sessionId>/` holds one conversation's artifacts:
- `index.json` contains the metadata.
- `<artifactId>.txt` holds each artifact's content.

The folder is owner-only (`0700`) and the files are `0600`. Writes are atomic and serialized per conversation by a file lock. Content is written before the index, so the index never points at missing content.

- **Deletion.** Deleting the conversation deletes its artifacts.
- **Forks and branches.** They start without artifacts; artifacts are not copied.
- **Transcript.** The transcript never contains artifact records. Exception: the agent's `artifactWrite` call is a normal tool call, so its arguments, including the content the model wrote, are saved like any other tool call. The artifact record is the source of truth for the current version. User edits, removals and artifacts made from messages never touch the transcript.

## Data model

```ts
interface ArtifactMeta {
  id: string;                    // "art_" + 24 hex
  sessionId: string;
  title: string;                 // 1–120 characters, single line
  format: "markdown" | "code";
  language?: string;             // code only, lowercase hint such as "typescript"
  bytes: number;                 // UTF-8 size of the content
  revision: number;              // 1 on creation, +1 per change
  createdAt: string;             // ISO 8601
  updatedAt: string;
  origin: { kind: "agent"; runId: string; toolCallId: string }
        | { kind: "message"; messageId: string }   // "<sessionId>:<eventIndex>"
        | { kind: "user" }
        | { kind: "auto"; runId: string; source: "response" | "file"; path?: string };  // path: workspace-relative
  updatedBy: "agent" | "user";
}
interface Artifact extends ArtifactMeta { content: string }
```

## Formats and safety

Artifact content is untrusted: it comes from the model or from a transcript.

- **`markdown`** (default). Render it as text-safe Markdown:
  - raw HTML is shown as text and never interpreted;
  - no scripts, iframes or event handlers;
  - links never navigate the app window; open them in the external browser;
  - remote images are not loaded automatically.
- **`code`**. Show it as escaped text in a `<pre>`. `language` is only a highlighting hint and nothing is executed.
- **Reserved: `html`, `svg`, `image`.** These are rejected with `format_unavailable` until a later contract version. A future HTML or SVG preview must render in a sandboxed frame:
  - `sandbox` without `allow-same-origin`;
  - a CSP of `default-src 'none'`;
  - no preload or bridge;
  - no access to the app token, the API or the filesystem;
  - served as a `blob:` or `srcdoc`, never from an app route that carries credentials.

The API returns artifacts only as JSON and never serves content as a page. Content containing NUL bytes is rejected. Recognizable secrets are redacted on write, as in transcripts.

## Limits

`limits` in `GET /api/sessions/:id/artifacts`:

| Limit | Value | Error |
| --- | --- | --- |
| Title | 120 characters | 400 `title_too_long` |
| Content of one artifact | 256 KiB (UTF-8) | 413 `content_too_large` |
| Artifacts per conversation | 50 | 409 `artifact_limit` |
| All content per conversation | 4 MiB | 413 `storage_limit` |
| Language hint | 40 characters, `[a-z0-9+#._-]` | 400 `invalid_language` |
| Artifacts created per run (agent) | 20 | tool error `run_artifact_limit` |

## HTTP API

All routes need the app token. Error bodies are `{ error, code, details? }`; details carry `limit`, `revision`, `formats` or `parameter` where relevant.

| Route | Body | Result |
| --- | --- | --- |
| `GET /api/sessions/:id/artifacts` | | `{ version: 1, sessionId, artifacts: ArtifactMeta[], formats, reservedFormats, limits }`, oldest first |
| `POST /api/sessions/:id/artifacts` | `{ title, content, format?, language? }` | 201 `{ version, artifact: Artifact }` |
| `POST /api/sessions/:id/artifacts` | `{ messageId, title? }` | 201 from an assistant message; the title defaults to its first heading or line |
| `GET /api/sessions/:id/artifacts/:artifactId` | | `{ version, artifact: Artifact }` |
| `PATCH /api/sessions/:id/artifacts/:artifactId` | `{ title?, content?, language?, baseRevision? }` | `{ version, artifact }`; the format cannot change |
| `DELETE /api/sessions/:id/artifacts/:artifactId` | | `{ version, removed: true, artifactId }` |

Unknown body fields are rejected (`invalid_parameter`).

| Code | Status | Meaning |
| --- | --- | --- |
| `session_not_found` | 404 | The conversation does not exist. |
| `artifact_not_found` | 404 | Unknown ID, or the artifact belongs to another conversation. |
| `invalid_title`, `title_too_long` | 400 | Empty or too long. |
| `invalid_format` | 400 | Not a known format. |
| `format_unavailable` | 400 | A reserved format (`html`, `svg`, `image`). |
| `invalid_content` | 400 | Not text, or contains NUL bytes. |
| `invalid_language` | 400 | Bad hint, or a hint on a Markdown artifact. |
| `invalid_message` | 400 | `messageId` is not an agent message with text in this conversation. |
| `content_too_large`, `storage_limit` | 413 | Size limits. |
| `artifact_limit` | 409 | 50 artifacts already. |
| `revision_conflict` | 409 | `baseRevision` is not the current revision; `details.revision` is the current one. |

Send `baseRevision` with user edits. The agent may change an artifact while it is open, and the conflict prevents overwriting the agent's newer version.

Artifact routes never take a run slot or the conversation's run lease. Artifacts can be read and edited while the conversation is running.

## The agent tool

```ts
artifactWrite({ artifactId?, title, content, format?: "markdown" | "code", language? })
→ { artifactId, action: "created" | "updated" | "unchanged", revision, title, bytes }
```

- **Create or update.** Without `artifactId` the tool creates an artifact. With it, the tool replaces that artifact's title and content; the format is kept.
- **Repeats.** Creating an artifact with the same title, format and content returns the existing one with `action: "unchanged"`.
- **No content in the result.** The tool result sent back to the model is compact and contains no content.
- **Failures.** They return a tool error starting with the stable code, for example `artifact_limit: …`.
- **Unsaved conversations.** A run whose conversation has not been saved yet cannot create artifacts.

## Events

**Run stream** (`POST /api/run`), sent as soon as the tool call succeeds, or just before the run finishes for automatic artifacts (`toolCallId: null`):

```ts
{ type: "artifact", data: {
  action: "created" | "updated", runId: string, sessionId: string, toolCallId: string | null,
  artifact: ArtifactMeta, content: string } }
```

**Workbench stream** (`GET /api/workbench/events` of the conversation's project), for agent changes and for API changes made by any client:

```ts
{ type: "artifact_changed", action: "created" | "updated" | "removed", sessionId, artifactId, revision?, title?, updatedBy? }
```

After a reload, `GET /api/sessions/:id/artifacts` restores the list. Artifacts do not depend on the run that made them.
