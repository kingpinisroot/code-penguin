# Memory Drafts contract (version 1)

Memory Drafts are project-memory notes that the agent proposes and the user reviews. Proposing a draft never writes project memory. Only the user's **Accept** writes, and it always creates a new note: it never changes or replaces an existing one. **Dismiss** keeps the draft's record so the same suggestion is not proposed again.

Implementation:
- `src/desktop/memory-drafts.ts`: limits, validation and the store.
- `src/desktop/memory-drafts-api.ts`: routes.
- `src/desktop/agent-tools.ts`: the agent's `proposeMemory` tool.
- `src/memory/filesystem.ts` (`createBrainFile`): writes the note without overwriting.

Tests: `test/desktop/memory-drafts.test.mjs`, `test/desktop/agent-tools-run.test.mjs` and `test/memory/filesystem.test.mjs`.

## Guarantees

- **No memory writes from the agent through this feature.**
  - `proposeMemory` only records a draft in application storage.
  - The agent has no tool to accept, dismiss or list drafts.
  - Acceptance happens only through the authenticated user routes below.
- **Accept creates; it never overwrites.**
  - The note is created in the project's existing memory folder: `<workspace>/.penguin/memory/`, or `.penguin/projects/<projectId>/memory/` under the launch workspace for a project without a folder.
  - Folder checks are the same as for other memory notes: no symlinked or non-directory path components, and the folder stays inside the workspace.
  - The note is created by hard-linking a fully written temporary file into place, so it fails when the name is taken, including by a symlink.
  - A taken name returns `memory_conflict` with a suggested free name, and the existing file is left unchanged.
- **Per project.** Drafts belong to one project ID. A draft is never visible, accepted or dismissed through another project.
- **Bound to the folder.** Each draft records the project's folder at proposal time. If the project later points elsewhere, the draft is `stale` and Accept returns `workspace_changed`. If the folder no longer exists, Accept returns `workspace_missing` and nothing is created.
- **Redaction.** Recognizable secrets in the title, content and reason are redacted when the draft is recorded, and so are the credentials the run itself uses.
- **Separate from `memoryWrite`.** The existing `memoryWrite` tool is unchanged: it writes memory directly when permissions allow, and it needs approval unless the permission mode accepts edits. Drafts are the reviewable path; see Known gaps.

## Storage

`<penguinHome>/memory-drafts/<projectId>.json` (owner-only, atomic writes, file lock per project):

```ts
interface MemoryDraft {
  id: string;                       // "md_" + 24 hex
  projectId: string;
  workspace: string | null;         // project folder when proposed
  title: string;                    // ≤ 120 characters, one line
  content: string;                  // Markdown, ≤ 16 KiB, ends with a newline
  reason: string;                   // ≤ 500 characters, one line
  status: "pending" | "accepted" | "dismissed";
  createdAt: string; updatedAt: string;
  origin: { sessionId?: string; runId?: string };
  acceptedAs?: { name: string; path: string };   // accepted drafts
}
```

API responses add `stale: boolean` and `staleReason?: "workspace_changed"`.

**Lifecycle.**
- `pending` → `accepted` (Accept) or `dismissed` (Dismiss). Both are final.
- Dismissing a dismissed draft is a no-op (200). Accepted drafts cannot be dismissed.

**Duplicates.** A suggestion is identified by its title and content, ignoring case and whitespace:
- the same suggestion while one is pending returns the existing draft (`duplicate: true`);
- after it was accepted, it fails with `already_accepted`;
- within 90 days of a dismissal, it fails with `recently_dismissed`. Up to 200 dismissals are remembered per project.

**Cleanup.**
- Pending drafts older than 30 days are dropped on the next change.
- At most 100 drafts are kept per project; the oldest decided drafts are removed first.
- Deleting a project deletes its drafts file. Its memory notes stay in its folder.

## Limits

`limits` in the list response:

| Limit | Value | Error |
| --- | --- | --- |
| Title | 120 characters | `title_too_long` |
| Content | 16 KiB | `content_too_large` (413) |
| Reason | 500 characters | `reason_too_long` |
| Pending drafts per project | 20 | `draft_limit` (409) |
| Proposals per run | 5 | tool error `run_draft_limit` |
| Drafts kept per project | 100 | pruned |
| Dismissals remembered | 200, 90 days | pruned |
| Pending age | 30 days | pruned |

## HTTP API

All routes need the app token. `projectId` defaults to the active project. Errors are `{ error, code, details? }`.

| Route | Body | Result |
| --- | --- | --- |
| `GET /api/memory/drafts?projectId=&status=` | | `{ version: 1, projectId, drafts, pending, limits }`; `status` filters by `pending`, `accepted` or `dismissed` |
| `GET /api/memory/drafts/:id?projectId=` | | `{ version, draft }` |
| `POST /api/memory/drafts/:id/accept` | `{ projectId?, name?, content? }` | `{ version, draft, note: { name, path } }` |
| `POST /api/memory/drafts/:id/dismiss` | `{ projectId? }` | `{ version, draft }` |

Accept options:
- `name` is the note filename: lowercase letters, digits and hyphens, ending in `.md`, up to 63 characters. It defaults to the title as a filename, for example `test-command.md`.
- `content` lets the user edit the note before accepting it. It has the same 16 KiB limit and is redacted the same way.

| Code | Status | Meaning |
| --- | --- | --- |
| `draft_not_found` | 404 | Unknown ID, or another project's draft. |
| `invalid_note_name` | 400 | `name` is not a plain `.md` filename. |
| `memory_conflict` | 409 | A note with that name exists. `details: { name, suggestion? }`. The draft stays pending. |
| `already_accepted` | 409 | The draft was accepted already. `details.acceptedAs` names the note. |
| `draft_dismissed` | 409 | The draft was dismissed. |
| `workspace_changed` | 409 | The project's folder changed since the proposal. |
| `workspace_missing` | 409 | The project's folder no longer exists. |
| `desktop_required` | 409 | Accept needs the installed desktop app, like other memory writes. Reading and dismissing work everywhere. |
| `busy` | 409 | Another short configuration write is in progress; retry. |

Accept and dismiss do not wait for runs. A run in progress keeps working, and a note accepted meanwhile is visible to the next memory read.

## The agent tool

```ts
proposeMemory({ title, content, reason })
→ { draftId, status: "pending", duplicate: boolean, note: "…unchanged until the user accepts it." }
```

- **Availability.** Same as `artifactWrite`: desktop chat runs of every runtime, including plan mode and Read Only. It is not offered to helpers or delegates. Codex threads started before this version do not have it.
- **Permissions.** Allowed by default. For native runs, permission rules can deny it or require approval. External runtimes have no approval prompt for it, so either rule withholds it.
- **Model guidance.** The agent is told to propose durable project facts on its own, without being asked, and only a few per task. It must not propose secrets, guesses, task progress, known facts or dismissed suggestions. Native runs get this in the system prompt; external runtimes get it in the tool description and the MCP server's instructions.
- **Errors.** Failures return a tool error starting with the stable code, for example `recently_dismissed: …`.

## Events

**Run stream**, when the agent proposes a draft:

```ts
{ type: "memory_draft", data: {
  action: "proposed", runId, sessionId: string | null, projectId, toolCallId, duplicate: boolean,
  draft: MemoryDraft & { stale: boolean } } }
```

**Workbench stream** of the project: `memory_draft_changed` with `action: "proposed" | "accepted" | "dismissed"`, `draftId`, `status` and `title`. A duplicate proposal sends no workbench event.

## Known gaps

- The `memoryWrite` tool still exists. In accept-edits or bypass mode the agent can write memory directly through it. A setting that routes all agent memory writes through drafts would be a separate change.
