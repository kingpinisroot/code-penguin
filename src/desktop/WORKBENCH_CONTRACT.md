# Desktop workbench contract

This is the backend and Electron contract for the right-side workbench: a read-only file viewer with image and PDF previews, Git changes, history and blame, user-started Git writes (stage, unstage, commit, push, pull request), live refresh, inline change artifacts in chat, reveal/open file actions, an embedded browser and an integrated terminal. Field names, error codes and channel names are stable. Implementation: `src/desktop/workbench.ts` (facade over `workbench-fs.ts`, `git-read.ts` and `turn-checkpoints.ts`), `src/desktop/workbench-api.ts`, `src/desktop/terminals.ts`, `src/desktop/git-write.ts`, `src/desktop/workbench-watch.ts`, `src/desktop/file-actions.ts`, `src/core/changes.ts`, `src/desktop/browser-policy.ts`, `src/desktop/browser-layout.ts`, `src/desktop/workbench-layout.ts`, `src/electron/main.ts` (plus `browser-view.ts`, `ipc.ts`, `keyring.ts` and `window.ts` beside it, built to `dist/electron/main.mjs`) and `src/electron/preload.ts` (built to `dist/electron/preload.cjs`).

## Renderer layout

While a chat is open, the renderer sends its ID as `session` on workspace, preview, Git, review, search and event requests (GET query or POST body) and in reveal/open messages. The new-worktree dialog reads the project branch without a session because it always starts from the project checkout. Chat changes restart the watcher. A folder change clears file previews and Git state. A stream closed with `workspace_changed` reconnects and refreshes the selected chat’s folder and branch badge.

Git and Tools share one dock on the right. A tool rail opens its tools, and the dock has two slots, one above the other. `workbench-layout.ts` holds the model and all of its rules as pure functions:

| Tool | Destination | Slot | Leaves |
| --- | --- | --- | --- |
| `changes` | Git | upper | `diffs`, `review` |
| `files` | Tools | upper | `files` |
| `browser` | Tools | upper | `browser` |
| `context` | Tools | upper | `details`, `drafts`, `artifacts` |
| `terminal` | Tools | lower | `terminal` |
| `sidechat` | Tools | lower | `sidechat` |

- The upper slot shows one leaf. The lower slot shows the terminal, the side chat or both side by side. Either slot may be empty, so a lower tool can be open alone. With both empty the workbench is closed.
- `lower` lists the open leaves with the one used last at the end. It is not a display order.
- `focus` names the slot in use. `focusedLeaf(layout)` gives the one leaf the `workbenchTab` route and the breadcrumb name. The command registry in `commands.ts` maps each route to its destination.
- A rail button toggles its tool. An upper tool replaces the upper leaf and reopens at the leaf it last showed. Closing a slot moves the focus to the other one.
- Files opened from Git can return to the mounted Git view. Browser activity belongs to Tools.
- Restoring the lower slot must not take the focus: call the terminal's `show({ focus: false })`. Without options it focuses the terminal.

The stage (`workbench-ui-stage.ts`) draws this model. Every panel stays a flat child of `.wb-slots` with `data-slot`, and `#workbench` carries `data-upper`, `data-lower` (`terminal` before `sidechat`), `data-columns` and `--wb-lower-h`. The dock width follows the destination of the upper leaf, or Tools without one, so opening a lower tool never moves the dock. The tool rail is hidden in drawer and sheet modes and in Settings.

Sizes, in CSS px:

- Width: `widthLimits()` allows 360 to 1040 and keeps 416 for the chat beside the rail. Without a saved width, Git opens at 920 where the limits allow it, otherwise at 480, and Tools at 440.
- Lower slot height: 333 by default. `clampLowerHeight()` keeps at least 240 for the upper slot and 160 for the lower one; the lower minimum wins where both do not fit.
- `workbench-splitter.ts` resizes both axes by pointer, arrow keys, Home, End and double-click. Only these edits save. A smaller window shows a smaller panel and keeps the preferred size.
- During a pointer drag the splitter sets `resizing` on the elements it is given. One of them must contain `#browser-viewport` whenever the drag can reach it, so that the native browser hides.
- At 1024 px and below the dock becomes a modal drawer, then a sheet at 700 px and below.

The layout is durable per project as the optional `layout` field of `GET`/`PUT /api/view-state`:

```ts
interface PersistedWorkbenchLayout {
  upper: "diffs" | "review" | "files" | "browser" | "details" | "drafts" | "artifacts" | null;
  lower: ("terminal" | "sidechat")[];             // no duplicates
  focus: "upper" | "lower";
  lowerHeight: number;                            // finite, stored between 160 and 10000
  widths: { Git?: number; Tools?: number };       // finite and positive, only widths the user set
}
```

A `PUT` with an invalid layout fails with 400 `invalid_parameter` (`parameter: "layout"`). Omitting `layout` keeps the stored one, so a client that saves only the route cannot erase it, and `null` removes it. The response has no `layout` field while none is stored. A damaged stored layout is dropped without losing the rest of the view.

`migrateLayout()` reads older places in this order. The leaves come from the durable layout, then from `penguin-tabs:<project>`. That record stays at version 2 and may carry `upper`, `lower`, `focus` and `lowerHeight` beside its old fields. Without them its `active` leaf fills its slot alone, so an old `terminal` or `sidechat` opens the lower slot with `upper: null`. Each width comes from the durable layout, then `penguin-panel-v2:<project>:<destination>`, `penguin-workbench-width:<project>` and `workbench-width`. A saved width is never widened to a newer default. The route still decides whether the workbench opens.

The version 2 record under `penguin-tabs:<project>` also partitions the old pins and recents by destination and remembers each last leaf. A former Details split seeds Context with Chat Details.

Settings temporarily hides the dock, exits browser fullscreen and clears the modal background. The route retains the requested leaf and file. A workspace change discards the suspended selection. On return, restore the requested destination at its normal width. A drawer or sheet traps focus again. Hide the native browser before switching away, cancel pending frames and ignore late visibility responses. Only show it after measuring the visible viewport.

Mod+B outside editing controls toggles the main sidebar on wide screens and operates the temporary navigation below 1280 px. The global `penguin-sidebar-hidden` preference leaves the existing rail choice and sidebar width intact.

Everything here is read-only except the five `POST /api/git/*` write routes under "Git writes". Those change only the index, HEAD, the current branch and its remote branch, and only when the user starts them. No endpoint or bridge method resets, checks out, merges, rebases, force-pushes or writes workspace files. "Viewed" markers in the changeset review are renderer state; the server does not store them.

Contents:

- HTTP API: tree, file, preview, Git status, diff, changeset, log and blame
- Git writes: stage, unstage, commit, push and pull request
- Live refresh: `GET /api/workbench/events`
- Inline change artifacts in chat
- Reveal and open: `window.penguinDesktop.workbench`
- Embedded browser: `window.penguinDesktop.browser`

## HTTP API

The endpoints in this section are `GET` requests to the local desktop server and need the usual `X-Penguin-Token` header. They are read-only: nothing writes to the workspace, the index or the repository. The write routes are under "Git writes".

**Workspace.** Each request uses the run workspace of the active project, the same folder agent runs use. A project without a workspace falls back to the workspace the desktop launched with. Pass `projectId=<id>` to target another project; an unknown ID returns 404. Every success response includes `projectId`, so a response that arrives after a project switch can be discarded.

**Paths.** Every `path` is workspace-relative and uses `/` separators. The root is `""`. Leading `./`, `.` segments and repeated slashes are normalized away. Responses never contain absolute paths. Requests are rejected for:

- an absolute path or one starting with `~` (`invalid_path`)
- control characters or more than 4096 characters (`invalid_path`)
- any `..` segment, even one that would resolve back inside (`outside_workspace`)

**Symlinks.** The server follows symlinks and checks the final target. A link whose target is outside the workspace, protected or broken is left out of the tree and returns an error if requested. A link to a location inside the workspace is listed with `symlink: true` under the link's own path. Symlinked folders are never expanded inline; request them with `?path=<link path>`.

**Protected paths** are hidden from every listing and return `denied` when requested. They come from the sandbox deny list: `.env`, `.env.*` (except `.env.example`), `.ssh`, `.gnupg`, `.aws`, `.kube`, `.netrc`, `.npmrc`, `.docker`, `.git-credentials`, `.pypirc`, `.codex`, the Penguin state directory, and any user or project `sandbox.denyPaths`. The file and diff endpoints also refuse `.git` internals.

The file endpoint also refuses files with more than one hard link, because a hard link can expose a protected file under another name.

**Excluded folders** are left out of the tree, and requesting one with `tree?path=` returns `excluded`: `.git`, `node_modules`, `dist`, `.penguin`, `.hg`, `.svn`, `.next`, `.nuxt`, `.svelte-kit`, `.turbo`, `.parcel-cache`, `.cache`, `.vite`, `coverage`, `.nyc_output`, `__pycache__`, `.venv`, `venv`, `.tox`, `.mypy_cache`, `.pytest_cache`, `.ruff_cache`, `.gradle`, `.terraform`, `.direnv`, `bower_components`, `target`, `build`, `out`.

Files inside an excluded folder, other than `.git`, can still be opened with `/api/workspace/file`. This lets a tracked file in, for example, `build/` open from the Git list.

### Errors

Errors use an HTTP status and this body:

```ts
{ error: string; code: WorkbenchErrorCode; details?: Record<string, unknown> }
```

`error` is a readable message that can be shown to the user. Base UI behavior on `code`. Bad or missing tokens and unknown projects return the server's usual `{ error }` body, with no `code`.

| `code` | Status | Meaning |
| --- | --- | --- |
| `invalid_path` | 400 | Missing, empty, absolute, `~`, too long or contains control characters |
| `invalid_parameter` | 400 | Bad `depth`, `staged`, `limit`, `cursor`, `fingerprint`, `revision`, `startLine` or `lineCount`; `details.parameter` names it |
| `outside_workspace` | 403 | `..` segment, or the path or its symlink target is outside the workspace |
| `denied` | 403 | Protected path, `.git` internals, a hard-linked file or an unreadable file |
| `excluded` | 403 | Tree request for a generated or dependency folder |
| `not_found` | 404 | The path does not exist (diff: it does not exist and has no Git change) |
| `not_a_directory` | 400 | Tree request for a file |
| `not_a_file` | 400 | File or diff request for a folder; file request for a socket, FIFO or device |
| `binary_file` | 415 | Contains a NUL byte or is not valid UTF-8; `details.size` |
| `file_too_large` | 413 | Over the limit; `details: { size, limit }` |
| `not_a_git_repository` | 409 | Diff requested in a workspace that is not a Git repository |
| `git_unavailable` | 503 | `git` is missing from the trusted directories on `PATH`, older than 2.38, or could not be verified to enforce `safe.bareRepository=explicit` |
| `git_timeout` | 504 | A Git command took longer than 10 s; `details.limit` in ms |
| `git_failed` | 500 | Git returned an error, such as a repository owned by another user (`safe.directory`) |
| `unsupported_preview` | 415 | Preview of a format outside the allowlist, or content that does not match its extension; `details.supported` lists extensions |
| `unknown_revision` | 404 | Log or blame `revision` does not name a commit |
| `untracked_file` | 409 | Blame of a file Git does not track yet |
| `changeset_changed` | 409 | Changeset `fingerprint` no longer matches; restart from the first page |
| `too_many_streams` | 429 | Event stream cap reached; `details.limit` |
| `watch_unavailable` | 503 | The workspace folder cannot be watched (for example, the OS watch limit is exhausted) |
| `not_active_project` | 409 | Reveal/open for a project that is not the active one (bridge only) |
| `unsafe_to_open` | 403 | Open requested for an executable or launcher file (bridge only) |

The Git write routes add the codes listed under "Git writes".

### Limits

| Limit | Value |
| --- | --- |
| Path length | 4096 characters |
| Tree `depth` | default 1, maximum 4 |
| Tree entries per response, across all levels | 2000 |
| File size | 1 MiB (1,048,576 bytes) |
| Git command runtime | 10 s per command |
| Git status files | 2000 (raw output capped at 4 MiB) |
| Diff patch | 512 KiB |
| Preview file | 10 MiB (10,485,760 bytes) |
| Changeset page | default 20 files, maximum 50 |
| Changeset patch per file and side | 64 KiB |
| Changeset patch text per page | 1 MiB (at least one file is always returned) |
| Log page | default 50 commits, maximum 100; body 4096 bytes per commit; raw output 2 MiB |
| Blame page | default 500 lines, maximum 2000; working-tree file 5 MiB; raw output 4 MiB |

Responses echo the limits that apply to them in `limits`.

### `GET /api/workspace/tree?path=<relative-dir>&depth=<1-4>`

`path` defaults to the workspace root. `depth` is the number of levels to load; `1` returns direct children only.

```ts
interface TreeResponse {
  projectId: string;
  path: string;                // normalized requested directory; "" for the root
  depth: number;
  entries: TreeEntry[];
  truncated: boolean;          // the 2000-entry limit was reached
  limits: { maxDepth: 4; maxEntries: 2000 };
}
interface TreeEntry {
  name: string;
  path: string;                // workspace-relative; for a symlink, the link's own path
  type: "file" | "directory";  // a symlink reports its target's type
  symlink: boolean;
  size?: number;               // bytes; files only
  children?: TreeEntry[];      // directories loaded in this response; see below
}
```

Directories are listed before files, and each group is sorted by name. Sockets, FIFOs, devices and names containing control characters are left out.

`children` is present, possibly as `[]`, when the response loaded that directory. When it is absent, the directory has not been loaded yet. That happens beyond `depth`, for symlinked folders, and for folders that were not reached before the entry limit. To load one, request `?path=<entry.path>`. The tree is filled breadth-first, so when `truncated` is true the deepest levels are missing first, and the directory being read when the limit was reached may be partial. A good approach is to fetch `depth=1` or `2` and load more as folders are expanded.

### `GET /api/workspace/file?path=<relative-file>`

```ts
interface FileResponse {
  projectId: string;
  path: string;                // normalized; the requested path even if it goes through a symlink
  name: string;
  size: number;                // bytes
  modifiedAt: string;          // ISO 8601
  language: string | null;     // highlight.js language guessed from the name, e.g. "typescript"
  encoding: "utf-8";
  eol: "lf" | "crlf" | "mixed" | "none";
  lineCount: number;           // 0 for an empty file; a final newline does not add a line
  content: string;             // full text, never partial
  hash: string;                // sha256 of the file bytes: a save names the version it was edited from
  limits: { maxBytes: 1048576 };
}
```

The endpoint returns only regular UTF-8 text files of 1 MiB or less. A leading byte-order mark is removed. Use `modifiedAt` and `size` to tell whether a reopened file changed.

### `PUT /api/workspace/file`

The editor's save. The body is `{ projectId?, session?, path, content, baseHash }` and the answer is `{ projectId, path, size, modifiedAt, hash }`.
- `baseHash` is the `hash` of the version the edit started from. When the file has changed since, the route returns 409 `file_changed` with `details.hash`, the current hash. Send that hash to overwrite on purpose.
- The file must already exist. It goes through the same checks as reading: inside the workspace, a regular file, not a link, not hard-linked, not protected, at most 1 MiB, UTF-8 text without NUL bytes.
- The content replaces the file in place, so the file keeps its mode and owner. A byte-order mark that reading removed is not written back. When writing fails, the old content is put back and the route returns 500 `save_failed`. A file that another program replaces during the save also returns `file_changed`.
- Errors: `invalid_parameter`, `not_found`, `denied`, `outside_workspace`, `not_a_file`, `file_too_large`, `binary_file`, `file_changed`, `save_failed`.

### Terminals: `/api/terminals`

The user's own shell, running in the chat's run folder: its worktree, or the project folder. It is not the agent's shell and not sandboxed, like a terminal in an editor. Code: `src/desktop/terminals.ts`.

| Route | Body | Success |
| --- | --- | --- |
| `POST /api/terminals` | `{ projectId?, session?, cols, rows }` | 201 `{ terminal: { id, projectId, sessionId, cwd, shell, title, createdAt, exited } }` |
| `GET /api/terminals?projectId=` | | `{ terminals }` |
| `GET /api/terminals/:id/stream` | | NDJSON: `{ type: "replay", data }`, then `output`; it ends with `exit` (`exitCode`, `signal`), `replaced` or `closed` |
| `POST /api/terminals/:id/input` | `{ data }` (up to 64 KiB) | `{ ok: true }` |
| `POST /api/terminals/:id/resize` | `{ cols: 2–500, rows: 1–200 }` | `{ ok: true }` |
| `DELETE /api/terminals/:id` | | `{ closed: true }` |

- **Lifetime.** Up to 8 terminals live as long as the server, so a reload re-attaches. A stream first replays the last 256 KiB. A newer stream replaces the older one, which then receives `replaced`. Closing a terminal sends `closed` to its stream and SIGHUP to the shell's process group, then SIGKILL after 2 s. The hang-up also ends the shell's jobs; one started with `nohup` survives, as in any terminal.
- **Shell.** The shell is `$SHELL -l`, falling back to `/bin/bash`. `ELECTRON_*`, `PENGUIN_DESKTOP_*` and `NODE_OPTIONS` are removed from its environment, and `TERM=xterm-256color`, `COLORTERM=truecolor` and `TERM_PROGRAM=CodePenguin` are set.
- **Errors.** `terminal_unavailable` (503) when the native module `node-pty` is missing, `too_many_terminals` (409), `workspace_changed` (409) and `not_found` (404).

### Runtime styles

The CSP allows `<style>` elements only with the nonce that the server creates at each start. `index.html` is served with `<meta name="penguin-style-nonce" content="…">`. CodeMirror receives it through `EditorView.cspNonce`. The renderer sets it on the style elements that xterm creates. There is no `'unsafe-inline'`.

### `GET /api/workspace/preview?path=<relative-file>`

Returns the raw bytes of an image or PDF for previewing. It is not JSON. Markdown, SVG, HTML and every other text format stay in `/api/workspace/file` as plain text; the backend never renders them.

| Extension | `Content-Type` | Kind |
| --- | --- | --- |
| `png` | `image/png` | `image` |
| `jpg`, `jpeg` | `image/jpeg` | `image` |
| `gif` | `image/gif` | `image` |
| `webp` | `image/webp` | `image` |
| `avif` | `image/avif` | `image` |
| `bmp` | `image/bmp` | `image` |
| `ico` | `image/x-icon` | `image` |
| `pdf` | `application/pdf` | `pdf` |

The extension (case-insensitive) chooses the format, and the file's leading bytes must match that format's signature. A mismatch returns `unsupported_preview`, so a renamed HTML or SVG file is never served. Files are read with the same checks as the file endpoint: protected paths, symlink targets, hard links, regular files only, and at most 10 MiB (`file_too_large` above it).

Success response headers:

| Header | Value |
| --- | --- |
| `Content-Type` | From the table above, never sniffed (`X-Content-Type-Options: nosniff`) |
| `Content-Length` | Size in bytes |
| `Content-Security-Policy` | `default-src 'none'; sandbox` |
| `Content-Disposition` | `attachment` |
| `Cross-Origin-Resource-Policy` | `same-origin` |
| `X-Frame-Options` | `DENY` |
| `Cache-Control` | `no-store` |
| `X-Penguin-Project-Id` | Project ID, URI-encoded (`decodeURIComponent`) |
| `X-Penguin-Preview-Kind` | `image` or `pdf` |
| `X-Penguin-Modified-At` | ISO 8601 modification time |

Errors use the usual JSON error body, so check `response.ok` before reading bytes.

**Consuming previews.** The token header means the URL cannot be used directly as an `<img src>`. Fetch the bytes and use a blob URL:

```js
const response = await fetch(`/api/workspace/preview?path=${encodeURIComponent(path)}`, { headers: { "X-Penguin-Token": token } });
if (!response.ok) throw await response.json();
const url = URL.createObjectURL(await response.blob());
image.src = url;            // the app CSP allows img-src blob:
// URL.revokeObjectURL(url) when the preview is replaced or closed
```

- Images: show them only in `<img>` or draw them to a `<canvas>`. Never insert them with `innerHTML`, `<object>`, `<embed>` or `<iframe>`.
- PDF: the app CSP blocks frames and objects, and Electron's built-in PDF plugin is not enabled, so a blob URL cannot be framed. Render the `ArrayBuffer` with a renderer-side viewer such as pdf.js (worker and scripts from `'self'`), or offer `penguinDesktop.workbench.openFile` to open it in the system viewer.
- Do not navigate the app window or the embedded browser to a preview URL. If it happens anyway, the response is a sandboxed, non-framable download.

### `GET /api/git/status`

```ts
interface GitStatusResponse {
  projectId: string;
  repository: boolean;         // false: not a Git workspace; branch null, files []
  repoName: string | null;     // basename of the repository root (not the workspace); null when repository is false
  branch: null | {
    head: string | null;       // branch name; null when detached
    oid: string | null;        // commit id; null before the first commit
    upstream: string | null;
    ahead: number | null;      // null without an upstream
    behind: number | null;
  };
  files: GitStatusEntry[];     // Git's order: tracked changes by path, then untracked by path
  counts: { staged: number; unstaged: number; untracked: number; conflicted: number };
  stats: null | {              // null when repository is false
    additions: number;         // lines added, for the "+N" badge
    deletions: number;         // lines removed, for the "−N" badge
    truncated: boolean;        // the totals are a lower bound (see below); show e.g. "+120+"
  };
  truncated: boolean;          // more than 2000 files, or output over 4 MiB
  limits: { maxFiles: 2000 };
}
type GitStatusCode = "." | "M" | "T" | "A" | "D" | "R" | "C" | "U" | "?";
interface GitStatusEntry {
  path: string;                // relative to the workspace, not the repository root
  origPath: string | null;     // source of a rename or copy, when inside the workspace and not protected
  index: GitStatusCode;        // staged column ("." = unchanged, "?" = untracked)
  worktree: GitStatusCode;     // unstaged column
  kind: "modified" | "added" | "deleted" | "renamed" | "copied" | "typechange" | "untracked" | "conflicted";
  staged: boolean;             // index !== "."  (false for conflicts)
  unstaged: boolean;           // worktree !== "."  (false for conflicts)
  untracked: boolean;
  conflicted: boolean;
  submodule: boolean;
}
```

The `index` and `worktree` letters work directly as badges. Use the booleans for the Staged, Changes and Untracked filters. A file can be both `staged` and `unstaged`; show it in both lists. `counts` are computed from the returned `files`.

**Line totals (`stats`).** Additive; only this endpoint computes them (`/api/git/changes` and review signatures do not).

- Tracked files: `git diff --numstat -z --no-renames HEAD -- .` from the workspace, i.e. staged and unstaged changes together against `HEAD`. Before the first commit (`branch.oid === null`) there is no `HEAD`; staged (`--cached`) and unstaged changes are summed instead. Git runs with the same config-free setup as every workbench Git call (no external diff, textconv or filter drivers) and the same 4 MiB / 10 s bounds.
- Untracked files: the lines of each listed untracked file, counted like `--numstat` counts a new file (a final line without a newline counts). At most 200 files and 2 MiB read in total; files are opened without following symlinks, must be regular files inside the workspace, and are re-checked against the deny list by their opened path.
- Same scope as `files`: only paths inside the workspace (repository paths are mapped through the workspace prefix), never `.git` internals or protected paths. A rename counts as a deletion plus an addition.
- `truncated: true` means some changes were not counted, for any of these reasons: the status listing was truncated (`truncated` above), the diff output hit its byte limit, more than 200 untracked files or 2 MiB of untracked content, or a changed file was skipped because it is binary (`-` in numstat, or a NUL byte in an untracked file), an untracked symlink, or unreadable. The response does not say which; treat the numbers as "at least".
- `deletions` never includes untracked files. Submodule working trees are not counted.

Untracked files are listed one by one; folders are not collapsed. Ignored files and protected paths are left out. If the workspace is a subfolder of a larger repository, only changes inside the workspace are reported, with workspace-relative paths. Submodule working trees are not scanned, so only submodule commit changes appear.

### `GET /api/git/diff?path=<relative-file>&staged=<true|false>`

`staged` accepts `true`, `1`, `false`, `0` or an empty value, and defaults to `false`. With `false`, the diff compares the working tree with the index. With `true`, it compares the index with `HEAD`.

```ts
interface GitDiffResponse {
  projectId: string;
  path: string;
  staged: boolean;
  status: GitStatusEntry | null;  // null: the file has no changes
  binary: boolean;
  truncated: boolean;             // patch cut at a line boundary at 512 KiB
  additions: number | null;       // null when binary or truncated
  deletions: number | null;
  patch: string;                  // unified diff with "diff --git" headers; "" when nothing differs
  hash: string;                   // sha256 of patch: hunk staging names the diff it was chosen from
  limits: { maxBytes: 524288 };
}
```

| Case | Result |
| --- | --- |
| Modified or typechange | Normal unified diff |
| Deleted file | Diff with `deleted file mode`; the path does not need to exist |
| Untracked file, `staged=false` | Diff against an empty file (`new file mode`) |
| Untracked file, `staged=true` | Empty `patch`, with `status` set |
| Staged rename, `staged=true` | Diff includes `rename from` and `rename to` |
| Unstaged change requested with `staged=true`, or the reverse | `patch: ""`, `additions: 0`, `deletions: 0` |
| Conflicted file, `staged=false` | Git's combined diff |
| Binary file | `binary: true`; `patch` holds only Git's `Binary files … differ` header |
| Unchanged existing file | `status: null`, `patch: ""` |
| Path that does not exist and is unchanged | 404 `not_found` |

Paths are passed to Git literally, so `*.ts` names a file called `*.ts` and is not a glob.

### `GET /api/git/changes?cursor=&limit=&fingerprint=`

The whole changeset, one bounded page at a time: every file from `/api/git/status`, in the same order, with its staged and unstaged diffs. There is no aggregate patch.

| Parameter | Meaning |
| --- | --- |
| `limit` | Files per page, 1–50, default 20 |
| `cursor` | `nextCursor` from the previous page; omit for the first page |
| `fingerprint` | `fingerprint` from the first page; optional, but send it with every later page |

```ts
interface ChangesetResponse {
  projectId: string;
  repository: boolean;            // false: not a Git workspace; files [] and fingerprint null
  branch: GitStatusResponse["branch"];
  counts: GitStatusResponse["counts"];   // for the whole changeset
  totalFiles: number;             // files in the whole changeset (at most 2000)
  fingerprint: string | null;     // 64 hex characters; see below
  offset: number;                 // index of files[0] in the whole changeset
  files: ChangesetFile[];
  nextCursor: string | null;      // null on the last page
  statusTruncated: boolean;       // the status listing itself hit 2000 files or 4 MiB
  limits: { maxFiles: 2000; defaultPageSize: 20; maxPageSize: 50; maxPatchBytesPerFile: 65536; maxPageBytes: 1048576 };
}
interface ChangesetFile {
  entry: GitStatusEntry;          // as in /api/git/status
  staged: FileDiff | null;        // index vs HEAD; null when entry.staged is false
  unstaged: FileDiff | null;      // worktree vs index; untracked: vs empty file; conflicted: combined diff
}
interface FileDiff {
  binary: boolean;
  truncated: boolean;             // patch cut at a line boundary at 64 KiB
  additions: number | null;       // null when binary or truncated
  deletions: number | null;
  patch: string;                  // same format as /api/git/diff
}
```

A page ends at `limit` files, or earlier when the patch text would pass 1 MiB. Every page contains at least one file, so paging always moves forward. The diff for a single side is capped at 64 KiB; use `/api/git/diff` (512 KiB) to show more of one file.

The `fingerprint` hashes the `HEAD` commit and the list of paths with their status letters. When later pages are requested with it and the changeset has changed in between (a file was added, removed, staged, renamed or committed), the server returns 409 `changeset_changed`. Start again from the first page. Edits that only change content within a file do not alter the fingerprint; a `git_changed` or `workspace_changed` event is the signal to reload diffs already shown.

Protected files and protected rename sources are left out, as in `/api/git/status`.

The AI Review Workbench reuses this endpoint's files, patches and `fingerprint`; its routes and findings format are in `docs/REVIEW_CONTRACT.md`.

### `GET /api/git/log?path=&revision=&cursor=&limit=`

Commits reachable from a revision, newest first, optionally limited to one path.

| Parameter | Meaning |
| --- | --- |
| `path` | Workspace-relative file or folder; omit for the whole workspace. A file's history follows renames (`--follow`). |
| `revision` | Branch, tag or commit to start from; default `HEAD` |
| `limit` | Commits per page, 1–100, default 50 |
| `cursor` | `nextCursor` from the previous page. It pins the starting commit, so new commits do not shift later pages; `revision` is ignored when a cursor is given. |

```ts
interface GitLogResponse {
  projectId: string;
  path: string | null;            // normalized path filter
  revision: string | null;        // resolved commit id; null when the branch has no commits yet
  commits: GitCommit[];
  nextCursor: string | null;      // "<commit id>.<skip>"; treat as opaque
  limits: { defaultPageSize: 50; maxPageSize: 100; maxBodyBytes: 4096 };
}
interface GitCommit {
  oid: string;                    // full commit id (40 hex, or 64 for SHA-256 repositories)
  parents: string[];
  author: { name: string; email: string; date: string };     // ISO 8601
  committer: { name: string; email: string; date: string };
  subject: string;
  body: string;                   // message after the subject, cut at 4096 bytes
  bodyTruncated: boolean;
}
```

A path that no longer exists, such as a deleted file, is accepted when it was inside the workspace, and its history is returned. A path that never existed returns an empty `commits` list. Untracked files also return an empty list. If the workspace is a subfolder of a larger repository, the whole-workspace log is limited to that folder. Signatures, decorations, mailmap and display settings from the repository configuration are not applied. Commit messages and names are author-controlled text; render them as text.

### `GET /api/git/blame?path=&revision=&startLine=&lineCount=`

Who last changed each line of a file, a range at a time.

| Parameter | Meaning |
| --- | --- |
| `path` | Workspace-relative file; required |
| `revision` | Commit to blame at. Omit it to blame the working-tree file, including uncommitted lines. |
| `startLine` | First line, 1-based, default 1 |
| `lineCount` | Lines per page, 1–2000, default 500 |

```ts
interface GitBlameResponse {
  projectId: string;
  path: string;
  revision: string | null;        // resolved commit id; null for the working tree
  startLine: number;
  lines: BlameLine[];
  commits: Record<string, BlameCommit>;  // keyed by oid; only commits used on this page
  nextStartLine: number | null;   // pass as startLine for the next page; null at the end
  truncated: boolean;             // Git's output passed 4 MiB; the page ends early
  limits: { defaultLineCount: 500; maxLineCount: 2000; maxFileBytes: 5242880 };
}
interface BlameLine {
  line: number;                   // line number in the blamed file
  oid: string;                    // all zeros for uncommitted lines
  originalLine: number;           // line number in originalPath at oid
  originalPath: string | null;    // workspace-relative; null when outside the workspace
  uncommitted: boolean;
  content: string;                // line text without the newline
}
interface BlameCommit {
  oid: string;
  author: { name: string; email: string; date: string; timezone: string };    // timezone like "+0100"
  committer: { name: string; email: string; date: string; timezone: string };
  summary: string;
  boundary: boolean;              // first commit of the history
  previous: { oid: string; path: string } | null;   // where the lines came from before oid
}
```

| Case | Result |
| --- | --- |
| Untracked file | 409 `untracked_file` |
| Deleted file, no `revision` | 404 `not_found`; pass a `revision` where it still existed |
| File missing at `revision` | 404 `not_found` |
| Binary file | 415 `binary_file` |
| Working-tree file over 5 MiB | 413 `file_too_large` |
| Folder | 400 `not_a_file` |
| `startLine` past the end | 400 `invalid_parameter` with `details: { parameter: "startLine", lineCount }` |
| Empty file | `lines: []`, `nextStartLine: null` |
| Symlink | 400 `invalid_path`; history is by real path, so blame the target |

**Revision input.** `revision` accepts branch, tag and commit names: letters, digits, `.`, `_`, `/` and `-`, starting with a letter or digit, at most 200 characters, optionally followed by up to eight `~N` or `^N` suffixes. Ranges (`..`), reflog syntax (`@{…}`), `:path` syntax, options and whitespace are rejected with `invalid_parameter`. The name is resolved with `git rev-parse --verify --end-of-options <name>^{commit}`; only the resulting commit id is passed to `log` or `blame`. Unknown names return 404 `unknown_revision`.

Log and blame paths go through the same validation as the other endpoints, plus: `.git` internals and protected paths return `denied`, and a path through a symlink returns `invalid_path`.

### Git safety

Git runs via `spawn(executable, args)` with the verified absolute host Git path and no shell. Git and `gh` receive the filtered host `PATH` described in [SANDBOX.md](../../docs/SANDBOX.md). User input is passed only as a pathspec after `--`, or as a validated revision through `rev-parse --end-of-options`, and is never used to build a command string. Git runs in the workspace with these settings:

- All inherited `GIT_*` environment variables are removed.
- `GIT_OPTIONAL_LOCKS=0`, so a read never refreshes the index.
- `GIT_LITERAL_PATHSPECS=1`.
- `GIT_TERMINAL_PROMPT=0`.

- `LC_ALL=C`, so error messages can be recognized.

Automatic Git operations use a temporary Git directory with a bounded HEAD snapshot, the original index, object store and refs. Only tracking branch, fetch refspec and basic file-mode, case and line-ending settings are carried over. Metadata discovery uses Git plumbing in the original repository. The workbench ignores global and system Git configuration and disables lazy fetching. Repository filter drivers, hooks and signature programs are unavailable to worktree commands. This can change how filtered files, including LFS files, appear. Shell Git commands retain their normal configuration and may run configured helpers.

Additional flags include `-c core.fsmonitor=false`, `core.untrackedCache=false`, `core.quotePath=false`, `color.ui=false` and `log.showSignature=false`, plus `--no-ext-diff` and `--no-textconv` on diffs, log and blame, and `--no-show-signature` on logs. Each command is killed after 10 s or when it passes its output limit. Git's stderr is never returned, because it can contain absolute paths.

## Git writes

These routes change the repository. The user starts each one in the workbench; agents cannot call them. Penguin's own agent has the `git_commit`, `git_push` and `git_pull_request` tools instead (see "Agent Git tools" below), and every agent can still use its sandboxed shell. Each is a `POST` with a JSON body, the usual `X-Penguin-Token` header and a matching `Origin`. `projectId` in the body picks the project like the query parameter of the read routes, and every success response includes it. Writes to one workspace folder (resolved through symlinks) run one at a time, in order. Closing the request cancels a write that has not finished.

| Route | Body | Success |
| --- | --- | --- |
| `/api/git/stage` | `{ paths: string[] }` | `{ staged: string[] }` |
| `/api/git/unstage` | `{ paths: string[] }` | `{ unstaged: string[] }` |
| `/api/git/stage-hunks` | `{ path, staged: boolean, diffHash, hunks: [{ index, lines? }] }` | `{ path, staged, diff }` |
| `/api/git/commit` | `{ message: string }` | `{ commit: { sha, shortSha, subject, branch } }` |
| `/api/git/push` | `{ confirm?: true, sha?, remote?, remoteBranch? }` | `{ preview }`, or with `confirm`: `{ pushed: boolean, preview }` |
| `/api/git/pull-request` | `{ title?, body?, base?, confirm?: true, sha?, via? }` | `{ preview }`, or with `confirm`: `{ created, via, url, existing?, preview }` |

**Paths.** Workspace-relative, deduplicated, at most 500. They go through the same validation as the read routes: `.git` internals and protected paths return `denied`, `..` returns `outside_workspace`. Stage runs `git add -A`, so it also records deletions. A folder stages everything below it; if that includes a protected file, the protected files are unstaged again and the call returns `denied` with `details.paths`. Unstage runs `git restore --staged`, or removes the index entry before the first commit.

**Hunks.** `staged: false` stages the chosen parts of the unstaged diff. `staged: true` unstages them from the staged diff.
- `diffHash` is the `hash` of the `/api/git/diff` answer they were chosen from. When the diff has changed since, the route returns `diff_changed`.
- `index` is the 0-based hunk number in that patch.
- `lines` optionally chooses single lines. They are numbered from 0 within the hunk, counting only `+` and `-` lines. An unchosen line keeps its current state.
- The server builds the patch from Git's own diff of the file; requests never carry patch text. It applies the patch to the index only, with `git apply --cached --recount` after `--check`, so the working tree never changes.
- The answer's `diff` is the fresh `/api/git/diff` answer of the same side.
- Binary files (`binary_file`), cut-off diffs (`truncated_diff`) and renamed files (`patch_failed`) are staged as a whole.
- Choosing single lines is refused with `patch_failed` for a deleted file, for a new file when unstaging, and for a hunk at a file end without a final newline. Stage those as a whole.
- A partial patch leaves out mode changes (`old mode`/`new mode`), so the file's mode changes only when it is staged as a whole.

**Commit.** Commits what is staged with the message as written, minus leading and trailing whitespace (up to 10,000 characters; `#` lines are kept). Hooks run on this computer, as in a terminal. An agent's commit differs, see "Agent Git tools".

**Push preview.** `{ remote, url, branch, remoteBranch, setsUpstream, sha, ahead, behind, commits }`. `sha` is the HEAD commit; send it back with `confirm: true`, and the write returns `preview_changed` if HEAD has moved since. `commits` lists up to 20 `{ sha, subject }` that the push would send. `url` never contains credentials. Show it and ask before sending `confirm: true`. The push sends `HEAD` to the branch's own name on its upstream remote (or `origin`), adds `--set-upstream` when there is none and never forces. It never pushes tags or submodules. With an upstream and nothing to send it returns `pushed: false`.

**Pull request preview.** `{ via: "gh" | "browser", base, head, sha, title, body, needsPush, commits, compareUrl? }`; `sha` works as for push. The title and body are suggested from the commits; `base` defaults to the remote's default branch. `via` is `gh` for `github.com` remotes when `gh auth status` succeeds, otherwise `browser` (also for GitLab). The browser compare page does not receive the edited title and body. With `confirm: true`, `gh` creates the pull request; with `browser` nothing is sent and `url` is the compare page to open. A pull request that already exists returns `existing: true` with its URL when `gh` reports it. Push the branch first: `needsPush` means `confirm` returns `push_first`.

### Write errors

Same body as the read routes. `details.output` is a redacted tail of Git's or `gh`'s output (up to 4000 characters), mainly for `hook_failed`, `push_rejected`, `auth_required`, `push_failed`, `pr_failed` and some `git_failed`; show it as plain text.

| `code` | Status | Meaning |
| --- | --- | --- |
| `not_trusted` | 403 | The project is not trusted; trust it first |
| `unsafe_repository_config` | 409 | The repository's own config names a program or redirect Git would use, or `.git` points to another repository or working tree; `details.keys` |
| `preview_changed` | 409 | `sha` no longer matches HEAD; show the new preview |
| `operation_in_progress` | 409 | A merge, rebase, cherry-pick, revert or bisect is unfinished |
| `index_locked` | 409 | `.git/index.lock` exists: another Git command is running or crashed |
| `detached_head` | 409 | No branch is checked out |
| `signing_required` | 409 | The repository signs commits; commit in a terminal |
| `nothing_to_commit` | 409 | Nothing is staged |
| `identity_missing` | 409 | Git has no user name or email |
| `hook_failed` | 409 | A commit or pre-push hook rejected the write |
| `nothing_to_push` | 409 | The branch has no commits |
| `no_remote` | 409 | The repository has no remote |
| `push_rejected` | 409 | The remote has commits this branch lacks |
| `auth_required` | 401 | Git could not sign in to the remote |
| `push_failed` | 502 | Another push error |
| `same_branch` | 409 | The branch is the pull request base itself |
| `pr_unavailable` | 409 | The remote is not on GitHub or GitLab |
| `push_first` | 409 | The branch has unpushed commits or no upstream |
| `pr_failed` | 502 | `gh pr create` failed |
| `gh_unavailable` | 503 | `gh` disappeared while creating the pull request |
| `diff_changed` | 409 | Hunk staging: the file's diff changed since it was shown; reload it |
| `truncated_diff` | 409 | Hunk staging: the diff was cut off; stage the whole file |
| `patch_failed` | 409 | Hunk staging: Git could not apply the chosen lines, or the file must be staged as a whole |
| `hidden_staged_files` | 409 | Agent commit: protected files or files outside the project are staged |

`invalid_parameter` (`paths`, `message`, `title`, `body`, `base`), `denied`, `outside_workspace`, `not_a_git_repository`, `git_unavailable`, `git_timeout` and `git_failed` keep their meanings. Stage, unstage, commit, push and `gh pr create` time out after 120 s; the checks around them after 15 to 30 s.

### Write safety

- Untrusted projects are refused, because hooks run like in a terminal (`--no-verify` is never passed).
- Inherited `GIT_*` variables and `SSH_ASKPASS` are removed. `GIT_TERMINAL_PROMPT=0`, `GIT_ASKPASS` and `GIT_EDITOR` point to no-op programs and `GH_PROMPT_DISABLED=1`, so nothing waits for input.
- The working tree must contain the workspace, and `.git` must be the repository's own folder, a linked worktree that points back to it, or a submodule's folder that names it.
- An agent can write `.git/config`, so the repository's own config is checked first; a config that cannot be read is refused. Keys that run a program or redirect a remote are refused: `core.sshCommand`, `core.fsmonitor`, `credential.*`, `url.*.insteadOf`, `gpg.*`, `commit.gpgsign`, `filter.*`, `include*`, `alias.*`, `protocol.*`, `http.*`, `remote.*.mirror`, `core.bare=true` and similar. Git LFS filters are allowed with their standard values, `core.worktree` only when it names this working tree, and `core.hooksPath` only inside the repository (`~user/…` is refused).
- Every push runs with `push.recurseSubmodules=no`, `push.followTags=false` and `push.gpgSign=false`.
- `GH_REPO` and `GH_HOST` are removed for `gh`.
- Global configuration and credential helpers stay in effect, so the user's normal sign-in works.
- Each command is spawned without a shell in its own process group, which is killed on timeout or cancel. Output is capped at 256 KiB.

### Agent Git tools

Penguin's own agent gets `git_commit { message, paths?, outsideSandbox? }`, `git_push {}` and `git_pull_request { title?, body?, base? }` in chat runs. Code: `GIT_*_TOOL_SPEC` in `agent-tools.ts`, `createAgentGit` in `agent-git.ts`, `confirmHostStep` in `core/tool-runner.ts`. External runtimes, delegates and helpers do not get them in 0.6.0.

- The tools use the same functions as the routes above, in the chat's run folder (its worktree or the project folder). They require a trusted project, and their writes queue with the user's.
- Each tool computes what it will do, then asks through the approval card:
  - `git_commit`: `{ message, branch, files, stat, hooks? }`. `paths` are staged only after approval, and the files must not have changed while the card was open (`preview_changed`). When the index holds protected files or files outside a subfolder project, the card could not show them, so the tool refuses with `hidden_staged_files` before asking.
  - `git_push`: the push preview without `sha`, plus `hooks?`.
  - `git_pull_request`: the pull request preview without `sha`. Push the branch first (`push_first`).
- **Approval rules.**
  - A commit asks like an edit. An allow rule, Full Access or a preset that does not prompt answers it, but it is never remembered.
  - A push or pull request asks every time (`always: true`), also in Full Access and with an allow rule. It is never remembered.
  - A deny rule refuses all three without asking.
  - Plan mode and Read Only do not offer them.
- The pushed commit is the one shown on the card: the push sends `sha` back, and also the `remote` and `remoteBranch` shown. A pull request sends back its `via`. When any of them changed, the write returns `preview_changed`.
- **Project hooks.** Without Full Access, a hook the project controls never runs on the host unannounced. "The project controls it" means: the repository's own hooks folder, a `core.hooksPath` from the repository's configuration, or any hooks folder inside the project or its Git folder, also through a link.
  - `hooks` on a card is `{ names, folder, place: "sandbox" | "host" }`: the project's hooks this step runs and where. It is absent when there are none. For `place: "host"` the card shows a warning.
  - Commands that read or stage (`git diff`, `git add`) run no project hooks at all. Git would otherwise run `post-index-change` before the user has seen a card.
  - `git_commit` stages on the host and commits inside the run's sandbox, with the same rights as the agent's shell. The user's Git name, email and time zone are passed in. `git reflog write` (Git 2.51) adds the reflog entry afterwards; with an older Git the commit has none.
  - A rejected commit returns `hook_failed` with the hook's output. With `outsideSandbox: true` the agent asks to run the hooks on the host. This asks every time (`always: true`), also with an allow rule or a preset that does not prompt; a deny rule refuses it.
  - The first card already asks for the host when the sandbox is unavailable or cannot show the hooks or repository, for example in a project inside a repository's subfolder, or a submodule.
  - `git_push` needs the user's sign-in, so an approved push runs the project's push hooks on the host. The card names them.
  - Hooks that change while a card is open return `preview_changed`.
  - Hooks from the user's own folder outside the project (a global `core.hooksPath`) run on the host as always, even if they call project files themselves.
  - Hooks in the repository's configuration (`hook.<name>.command`, Git 2.54) return `unsafe_repository_config`. The sandbox leaves that configuration out, so they could not run there.
  - With Full Access, and for the user's own writes above, Git runs hooks as in a terminal.

## Worktree chats

A chat can work in its own Git worktree (opt-in when it is created). Code: `src/desktop/worktrees.ts`, `chatContext` in
`server-request.ts`, `workbenchContext` in `server-workbench.ts`, `SessionWorktree` in `src/sessions/index.ts`.

- **Location and branch.** `$XDG_DATA_HOME/code-penguin/worktrees/<projectId>/<chatId>` (default `~/.local/share`), branch
  `penguin/<chatId>`. Both derive from IDs; no route accepts a path. At most 8 worktree chats per project; folders of deleted chats stay on disk and do not count. A project in a
  subfolder of its repository works in the same subfolder of the worktree.
- **Create.** `POST /api/sessions` with `worktree: true` (optional `worktreeBase`: a branch, tag or commit; default the
  project's current branch). Requires a trusted project whose own Git config passes the Git write checks. The checkout runs
  no hooks; the worktree is locked. The chat is created first and deleted again if Git fails. Errors: 403 `not_trusted`,
  409 `not_a_git_repository`, `unsafe_repository_config`, `worktree_limit`, `worktree_unsupported` (submodule, no project
  folder), `worktree_failed` (no commit yet, unknown base, branch exists). The 201 answer and the session payload carry
  `worktree: { branch, base, path, createdAt, missing? }`; `workspaceFolder` is the chat's run folder.
- **Scope.** Every workbench, Git read and write, preview, search, review, context, file action and event stream request
  takes `session=<chatId>` (query, or the JSON body for POST). With a worktree chat the scope is its folder, otherwise the
  project folder. File requests include the active chat ID, including `revealFile` and `openFile` bridge calls with
  `{ projectId, path, session }`. Runs, mentions and checkpoints of the chat use the same folder. Trust, preferences and configuration
  choices always come from the project folder. A chat whose folder is gone falls back to the project folder and reports
  `missing: true`. Event streams of a worktree chat end with `workspace_changed` when the folder goes away.
- **Remove.** `POST /api/sessions/:id/worktree/remove` with optional `force`. A clean worktree is removed and the branch
  stays; the chat continues in the project folder (`{ removed, branch, session }`). Uncommitted changes or ignored entries give
  409 `worktree_dirty` with `details: { changes, ignored }`. The renderer shows the server warning even for ignored files
  alone and retries with `force: true` only after a second, destructive confirmation. The route refuses while the chat runs.
- **Delete and fork.** The delete dialog explains that worktrees and branches stay. When present, the response lists
  `keptWorktrees: [{ sessionId, path, branch }]`. A fork starts in the project folder.
- **Merge back.** Commit in the chat, push its branch and open a pull request with the Git panel. There is no local merge.
- **Sandbox.** See `docs/SANDBOX.md` (Linked worktrees): agents can commit in the worktree; config and hooks stay protected,
  and refs are shared with the repository.

## Live refresh: `GET /api/workbench/events`

A long-lived stream of change notifications for one project. `EventSource` cannot send the token header, so this is a streaming `fetch`. The response is `application/x-ndjson`: one JSON object per line.

```js
const response = await fetch(`/api/workbench/events?projectId=${encodeURIComponent(id)}`,
  { headers: { "X-Penguin-Token": token }, signal: controller.signal });
if (!response.ok) throw await response.json();   // 429 too_many_streams, 503 watch_unavailable, 404 …
const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
let buffer = "";
for (;;) {
  const { value, done } = await reader.read();
  if (done) break;                                  // stream ended: see "Reconnecting"
  buffer += value;
  const lines = buffer.split("\n");
  buffer = lines.pop();
  for (const line of lines) if (line) handle(JSON.parse(line));
}
```

`projectId` is optional and defaults to the active project. The stream watches that project's run workspace, the same folder the other endpoints use. Abort the controller to close it.

Every event has `type`, `projectId` and `seq`, a counter that starts at 1 for each stream.

```ts
type WorkbenchEvent = { projectId: string; seq: number } & (
  | { type: "ready"; watchedDirectories: number; limited: boolean; degraded: boolean; git: boolean;
      limits: { maxDirectories: 2000; debounceMs: 250; maxDelayMs: 1000; maxPathsPerEvent: 200; maxStreams: 8; pingMs: 25000 } }
  | { type: "workspace_changed"; directories: string[]; paths: string[]; overflow: boolean }
  | { type: "git_changed" }
  | { type: "watch_status"; watchedDirectories: number; limited: boolean; degraded: boolean }
  | { type: "active_project_changed"; activeProjectId: string | null }
  | { type: "artifact_changed"; action: "created" | "updated" | "removed"; sessionId: string; artifactId: string;
      revision?: number; title?: string; updatedBy?: "agent" | "user" }
  | { type: "memory_draft_changed"; action: "proposed" | "accepted" | "dismissed"; draftId: string;
      status: "pending" | "accepted" | "dismissed"; title: string }
  | { type: "ping" }
  | { type: "closed"; reason: "workspace_removed" | "project_removed" | "workspace_changed" | "shutdown" }
);
```

| Event | Meaning and what to do |
| --- | --- |
| `ready` | Always first. `git` is true when the repository's index, `HEAD` and branch refs are watched. |
| `workspace_changed` | Files or folders were created, changed, renamed or deleted. `directories` are the folders whose listings may have changed (`""` is the root); reload those tree nodes if they are expanded. `paths` are the entries that changed; reload an open file or preview whose path is listed. All paths are workspace-relative and sorted. With `overflow: true`, the lists were cut at 200 entries: reload everything visible. Also refresh Git status, because a workspace change usually changes status too. |
| `git_changed` | The index, `HEAD` or a local branch changed, for example after `git add`, a commit or a checkout outside the app. Refresh Git status, open diffs, the changeset and history. |
| `watch_status` | `limited` became true (the 2000-folder cap or the OS watch limit was reached; some folders are not watched) or `degraded` became true (a watcher failed). Keep the stream, but show manual refresh, and refresh on focus. |
| `active_project_changed` | The active project changed. This stream keeps watching its own project; switch streams if the workbench follows the active project. Reveal/open only work for the active project. |
| `artifact_changed` | An artifact of a conversation in this project changed, by the agent or through the API. Refetch it if it is open (`GET /api/sessions/:sessionId/artifacts/:artifactId`); `removed` has no revision. See `ARTIFACTS_CONTRACT.md`. |
| `memory_draft_changed` | A memory draft of this project was proposed, accepted or dismissed. Refresh the drafts list or badge. See `MEMORY_DRAFTS_CONTRACT.md`. |
| `ping` | Keep-alive every 25 s. Treat 60 s without any line as a dead connection. |
| `closed` | Last event before the server ends the stream. `workspace_removed`: the folder was deleted. `project_removed`: the project was deleted. `workspace_changed`: the project now points to another folder; reconnect. `shutdown`: the app is closing. |

Bursts are debounced: events are sent 250 ms after the last file-system change, and at most 1 s after the first change of a continuous burst. One burst produces at most one `workspace_changed` followed by at most one `git_changed`.

**What is watched.** Each real folder in the workspace has its own non-recursive watcher. Folders are added breadth-first up to 2000 per workspace. New folders are picked up as they appear, and deleted folders are dropped. Protected paths, excluded folders (the tree's list, including `.git` and `node_modules`) and names with control characters are neither watched nor reported. Symlinks are reported when they change but never followed, so nothing outside the workspace is watched. Inside `.git`, only the Git directory itself and `refs/heads` are watched, ignoring `*.lock` files. In a linked worktree, branch refs live in the main repository and are not watched; `HEAD` and the index still are. Changes inside excluded folders such as `node_modules`, `dist` and `build` are not reported.

Streams for the same workspace share one set of watchers. Watchers are released when the last stream closes. At most 8 streams can be open per app; one per window is enough.

**Reconnecting.** Events that happen while no stream is open are lost. After any disconnection (the read ends without a `closed` event, a network error, or a `ping` timeout), reconnect with backoff, for example 1 s, 2 s, 4 s and so on up to 30 s. After the new `ready`, refetch the tree nodes, Git status and open files that are visible. After `closed`:

- `workspace_changed`: reconnect immediately.
- `project_removed` or `workspace_removed`: do not reconnect until the user selects a project.
- `shutdown`: do not reconnect.

A 429 means other streams are still open; close unused ones and retry with backoff. A 503 `watch_unavailable` means live refresh is not possible for this workspace; fall back to manual refresh.

## Inline change artifacts in chat

"Change artifacts" are the per-tool-call diffs described here. They are unrelated to conversation artifacts (`ARTIFACTS_CONTRACT.md`): a changed file never becomes a conversation artifact.

When the agent changes files with the built-in `writeFile`, `editFile` or `applyPatch` tools, the tool result message carries a structured, bounded diff of what actually changed on disk. It is computed from before and after snapshots of each target file, not from the tool's arguments, so it shows the real result: a failed or refused call has no artifact.

Where artifacts appear:

- Live: on `message` events of `/api/run` with `role: "tool"`, as `data.changes`.
- Saved chats: on tool events in `GET /api/sessions/:id`, both in `events[].changes` and on the matching `timeline` item. Artifacts are stored in the session file, so they reappear when a chat is reopened, also after a restart.
- Tool messages in both places also carry `toolCallId`. In the timeline it matches a call in `toolCalls` of the assistant message at `assistantEventIndex`.

Artifacts are kept out of the model's context: providers never receive them.

```ts
interface ChangeArtifact {
  version: 1;
  tool: "writeFile" | "editFile" | "applyPatch";
  toolCallId: string;
  files: ChangeFile[];            // at most 20
  omittedFiles: number;           // changed files beyond 20 (no entries)
}
interface ChangeFile {
  path: string;                   // workspace-relative, "/" separators; never absolute or with ".."
  previousPath: string | null;    // source of an applyPatch move ("*** Move to:"); null otherwise
  status: "added" | "modified" | "deleted" | "renamed";
  additions: number | null;       // whole-file counts, even when the patch is cut or omitted
  deletions: number | null;       // null when binary, too large or unreadable
  binary: boolean;
  patch: string | null;           // unified diff, see below; null when omitted
  omitted: null | "binary" | "too_large" | "unreadable" | "file_limit" | "call_limit" | "run_limit" | "session_limit";
  truncated: boolean;             // patch present but cut at a line boundary
  redacted: boolean;              // secret-looking values in the patch were masked
}
```

`patch` starts with `--- a/<old path>` or `--- /dev/null`, then `+++ b/<path>` or `+++ /dev/null`, then hunks with Git-style `@@ -a,b +c,d @@` headers and three lines of context. A missing final newline is marked with `\ No newline at end of file`. There is no `diff --git` line. Very different files, more than 2000 line edits apart, are shown as one block that removes every old line and adds every new line.

| `omitted` | Meaning |
| --- | --- |
| `binary` | The file contains a NUL byte or is not valid UTF-8, before or after |
| `too_large` | The file is over 1 MiB, before or after |
| `unreadable` | The file could not be read; protected files are always `unreadable` |
| `file_limit` | The patch passed 16 KiB for this file; `truncated` is true when part of it is kept |
| `call_limit` | The patch would pass 40 KiB for this tool call, or the saved event would pass 60 KiB |
| `run_limit` | The patch would pass 256 KiB for this agent run (one user message) |
| `session_limit` | The session file passed 4 MiB; only the file list is stored |

A partial patch is kept only when it holds at least one whole hunk; otherwise `patch` is null.

**Redaction.** Before an artifact is stored or sent, the patch text is redacted. That covers private-key blocks, AWS access key IDs, GitHub, Slack and Google API tokens, JWTs, and values assigned to names such as `password`, `token`, `secret` or `api_key`. The session writer redacts again on save. Redaction can over-match, for example `token = getToken()` in code, so a masked line in an artifact does not always mean the file contains a secret. Use `/api/git/diff` to see the real file diff.

**Supported operations:**

| Operation | Captured |
| --- | --- |
| `writeFile` (create or overwrite) | Yes |
| `editFile` | Yes |
| `applyPatch`: add, update, delete, move (`*** Move to:`) | Yes, one entry per file |
| A rewrite with identical content | No artifact (nothing changed) |
| `bash` and other shell commands | No |
| MCP tools | No |
| Subagents (`task`) | No; their writes are not attributed to the parent's tool calls |
| External runtimes (Codex, Antigravity) | No |
| Standalone tool runs (`/api/tool`) | No |
| Calls whose result a `post_tool` hook blocked, or that were stopped mid-call | No, although the file may have changed; a hook that only transforms the result keeps the artifact |
| Writes to a symlink inside the workspace | Listed with `omitted: "unreadable"`, no patch |
| Paths outside the workspace | No (the tools refuse them) |

Unsupported operations simply have no `changes` field on their tool message. Do not show "no changes" for them; show the normal tool result. Treat a missing or unrecognized `changes` value, or a `version` other than 1, as no artifact. Sessions saved before this feature have no artifacts.

To show the current state of a file after a run, use the Git endpoints: artifacts describe each call at the time it ran, and later calls or other programs may have changed the file since.

## Reveal and open: `window.penguinDesktop.workbench`

Two narrow Electron bridge methods for workspace files. Both are only in the desktop app.

| Method | Effect |
| --- | --- |
| `revealFile({ projectId, path, session? })` | Shows the file or folder in the system file manager (`shell.showItemInFolder`) |
| `openFile({ projectId, path, session? })` | Opens the file with the OS default application (`shell.openPath`) |

Both resolve to a result and never reject:

```ts
type FileActionResult = { ok: true } | { ok: false; code: string; error: string };
```

The preload passes only `projectId`, `path` and optional `session` as strings; any other fields are dropped. The main process then checks everything again:

- The request must come from the app's top frame and origin (`untrusted_sender`).
- `projectId` must be a valid ID (`invalid_parameter`) and the **active** project (`not_active_project`).
- `path` gets the full workspace path validation: relative, no `..`, inside the project's run workspace after following symlinks, not protected, not in `.git`, no hard-linked files (`invalid_path`, `outside_workspace`, `denied`, `not_found`).
- `openFile` accepts only regular files (`not_a_file`; reveal folders instead). It refuses executable files and launcher or installer types (`unsafe_to_open`): `.desktop`, `.sh` and other shell scripts, `.AppImage`, `.run`, `.bin`, `.exe`, `.msi`, `.bat`, `.cmd`, `.com`, `.ps1`, `.vbs`, `.jar`, `.command`, `.app`, `.deb`, `.rpm`, `.flatpakref`, `.flatpakrepo`, `.snap`, `.pkg`, `.dmg`, `.scr`, `.lnk`, `.url`, `.webloc`, `.service`, `.so` and `.elf`.
- If no application can open the file, the result is `action_failed`.

Other failures are reported as `action_failed` with a generic message. The renderer never receives an absolute path, and there is no way to open arbitrary paths or URLs or run commands. Show `error` to the user on failure.

IPC channels, for reference: `workbench:reveal-file` and `workbench:open-file` (invokes).

## Native context menus (Electron)

`window.penguinDesktop.showContextMenu({ x, y, actions })` opens a native menu at CSS pixel coordinates and resolves once it has closed. Types are in `ipc-types.ts`; the renderer's menus are built in `context-menu.ts`.

- An action is an edit role (`cut`, `copy`, `paste`, `selectAll`), a separator, or `{ id, label, disabled? }`. IDs are strings of 1–128 characters. Labels become one line of at most 80 characters.
- The main process (`src/electron/context-menu.ts`) drops invalid rows and needless separators, and refuses more than 20 actions.
- `onContextMenuAction(callback)` reports the chosen `id` and returns an unsubscribe function. The event can arrive just before or just after the menu closes, so `context-menu.ts` gives every menu its own ID prefix and runs one action per menu.
- Open the menu inside `workbench.withMenu()`, which keeps the embedded browser hidden until the menu has closed.

## Embedded browser (Electron)

The browser is a pool of Electron `WebContentsView`s layered over the renderer: the primary slot, plus one slot per concurrent native run that uses the browser (`BrowserPool`, `src/browser/pool.ts`). Only the active slot is ever visible. The main process owns the views, and the renderer controls them through `window.penguinDesktop.browser`. `webviewTag` stays disabled.

### Isolation

- It uses its own session, partition `penguin-workbench-browser`, shared by every slot of the window behind one proxy. The partition is in memory, so cookies and storage do not survive a restart and are never shared with the app.
- Every slot's view has the same web preferences, request rules and navigation guards listed here.
- Pages run with `sandbox`, `contextIsolation` and `webSecurity` enabled, Node integration disabled everywhere, and no preload. Pages cannot see `penguinDesktop`.
- Only `http:` and `https:` top-level pages are allowed. Subresources may also use `ws:`, `wss:`, `data:` and `blob:`.
- These are blocked: URLs with embedded credentials, every other scheme, and every request to the desktop's own server (`127.0.0.1`, `localhost` or `[::1]` on its port).
- All permission requests are denied: camera, microphone, geolocation, notifications, clipboard, devices and others. Downloads are cancelled. `beforeunload` prompts are ignored.
- `window.open` and `target=_blank` never create a window. An allowed URL opens in the same view; anything else is blocked. The browser can never navigate the app renderer.
- When a page navigates or redirects to a blocked URL, it stays where it was, and state reports `error.kind: "blocked"`. Chromium itself also blocks some navigations, such as web to `file:`; those leave the page unchanged without an error.

### Preload bridge: `window.penguinDesktop.browser`

All methods return Promises. A rejection carries an `Error` whose message is suitable for display. Electron prefixes it with `Error invoking remote method …`, so strip everything up to the last `Error: `.

| Method | Resolves | Notes |
| --- | --- | --- |
| `show(bounds?, token?)` | `BrowserState` | Creates the active slot's view on first use and shows it. Rejects if no bounds were ever supplied. `token` orders layout calls; see [Layout tokens](#layout-tokens). |
| `hide(token?)` | `BrowserState` | Hides the view and keeps every page loaded. |
| `setBounds(bounds, token?)` | `undefined` | Repositions the view. Call it whenever the container moves or resizes. |
| `navigate(url, context?)` | `BrowserState` | Address-bar input; see URL rules below. `context` is `{ projectId?, sessionId?, label? }`, where the user is: an unowned slot becomes that project's and chat's, and if the active slot belongs to another project the URL opens in a slot of `projectId`, which becomes active. Resolves once navigation starts. Load progress and failures arrive as state events. |
| `back()` / `forward()` | `BrowserState` | Does nothing when not possible. |
| `reload()` | `BrowserState` | Does nothing before the first navigation. |
| `getState()` | `BrowserState` | Current snapshot. |
| `select(slotId)` | `BrowserState` | Show another slot from `state.slots` (`slotId`: string, 1–128 characters). Leaving an unused idle run slot closes it. Rejects with "Browser session not found." for an unknown slot. |
| `closeSlot(slotId)` | `BrowserState` | Close an idle slot. Closing `"primary"` drops its page and owner and leaves a blank primary. Rejects for a primary that is blank or running, and for a slot whose conversation is still running. If the closed slot was shown, another slot of its project is shown, else the primary. |
| `onState(callback)` | unsubscribe function | `callback(state: BrowserState)` on every change: loading, navigation, title, errors, show/hide. Call the returned function to remove the listener. |

Navigation, history and reload act on the active slot.

The **Full screen browser** button expands the workbench to fill the app window and hides the splitter. Toggle it again, press Escape, switch tabs or close the workbench to restore the previous width. The address field, dialogs, menus and open sidebar handle Escape first.

Opening a saved chat selects its browser once the slot has been used, is loading a page or has an active agent. A manual browser tab choice survives page updates until the chat, slot or run changes. New Chat leaves the selected browser alone.

Only the selected project's slots, and slots without a project, have tabs. Selecting a project whose slots are not active selects its chat's slot, else its latest one. While it has none and another project's slot is active, the renderer hides the native view, the tabs and the agent bar and shows an empty browser. The other project's slots stay open and return with that project. The tabs are hidden while a single blank primary is all there is.

IPC channels, for reference: `workbench-browser:{show,hide,set-bounds,navigate,back,forward,reload,get-state,select,close-slot}` for invokes and `workbench-browser:state` for events. The main process rejects calls that do not come from the app's top frame and origin. `select` and `close-slot` take one string argument, the slot ID; the bridge exposes them as `select(slotId)` and `closeSlot(slotId)`. `navigate` takes the address and the optional context. The preload normalizes and copies only its three fields (`projectId`, `sessionId`, `label`), and the main process revalidates and rejects malformed IPC payloads (IDs are strings of 1–128 characters).

```ts
interface BrowserState {
  visible: boolean;
  url: string;          // "" before the first navigation
  title: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  error: null | {
    kind: "load" | "blocked" | "crashed";
    code: number | null;  // Chromium net error for "load" (e.g. -105), otherwise null
    description: string;  // e.g. "ERR_NAME_NOT_RESOLVED"
    url: string;
  };                      // cleared when a new main-frame navigation starts
  httpStatus: number | null;
  activeSlotId: string;   // "primary", "run:<runId>", or "tab:<n>"; the fields above describe this slot
  slots: BrowserSlot[];   // every open slot, primary first
  layoutToken?: BrowserLayoutToken; // the last accepted layout call; absent before the first one with a token
}
interface BrowserSlot {
  id: string;
  kind: "primary" | "run";
  label: string;          // single line, at most 80 characters: the conversation title, prompt or "Browser"
  sessionId: string | null;
  projectId: string | null;
  runId: string | null;   // null when idle
  url: string;
  title: string;
  loading: boolean;
  active: boolean;
  used: boolean;
  agentActive: boolean;
}
interface BrowserBounds { x: number; y: number; width: number; height: number }
interface BrowserLayoutToken { epoch: string; seq: number; viewport: { width: number; height: number } }
```

`BrowserState` also has `agent`: `null`, or the run that controls the active slot with its current action and recent activity. Slot lifetimes and capacity are in `BROWSER_AGENT_CONTRACT.md` under "Concurrent browser sessions". Native Penguin runs can drive this view through browser tools, including the managed read-only workspace preview (`browserPreview`, `/api/preview*`); see `BROWSER_AGENT_CONTRACT.md`. Run-turn grouping and queued guidance are in `RUN_TURNS_CONTRACT.md`. Screenshots of this view (`browserScreenshot`) are described in `BROWSER_AGENT_CONTRACT.md` under "Screenshots". The sidechat is in `SIDECHAT_CONTRACT.md`, and the compact tool-call `display` in `TOOL_EVENTS_CONTRACT.md`.

**URL rules for `navigate`.** Input is trimmed and may not contain whitespace or be longer than 8192 characters. The scheme is added when missing:

- `localhost`, `127.x.x.x`, `0.0.0.0` and `[::1]` get `http://`.
- Anything else gets `https://`.

Local development addresses require explicit [window approval](BROWSER_AGENT_CONTRACT.md#action-policy) after normalization. For example, `localhost:5173` becomes `http://localhost:5173/` and `example.com` becomes `https://example.com/`. Explicit `http(s)://` input is kept as written. Other schemes reject, including `javascript:`, `file:`, `data:`, `about:`, `chrome:`, `view-source:`, `ws:` and `mailto:`. Embedded credentials and the desktop's own origin also reject.

### Bounds and layout

`bounds` is in **CSS pixels relative to the top-left corner of the renderer viewport**, the coordinate space of `Element.getBoundingClientRect()`. The main process multiplies by the renderer zoom factor to get window DIPs, rounds the result, and clamps it to the window content area. You do not need to handle zoom or device pixel ratio.

The values must be finite numbers, with `width` and `height` of 0 or more. Pass a **plain object**. A `DOMRect` loses its fields when it crosses the context bridge.

```js
const box = container.getBoundingClientRect();
await penguinDesktop.browser.setBounds({ x: box.x, y: box.y, width: box.width, height: box.height });
```

The renderer is responsible for keeping the view aligned:

- Call `setBounds` from a `ResizeObserver` on the browser container and from a window `resize` listener. Panel resizes, splitter drags and sidebar toggles change the container without resizing the window. Requesting one update per animation frame is enough.
- The view is a native layer drawn above all renderer content, so DOM menus, popovers and modals cannot appear over it. Call `hide()`, or set zero-size bounds, while an overlay covers the browser area, and `show()` afterwards. Also call `hide()` when the Browser tab is not active.
- `#browser-viewport` belongs to the upper slot. Inside any `[data-slot]` element, the view shows only while the nearest one is `data-slot="upper"`. A dock that supplies its own `browserHost.element` is exempt.
- Before a `show`, measure until two consecutive frames give the same bounds, so that a slot or width still in motion does not flash the view at a wrong place. While the view is shown, send every change as `setBounds` at once.
- When the window is resized, the main process moves the last bounds along with the right and bottom edges (`reprojectBounds()`) and clamps them to the new content size. The top, the width and the right and bottom insets stay, so the view covers neither the lower slot nor anything outside the window before the renderer's next `setBounds`.
- A renderer reload or project switch hides the view automatically, because the old container no longer exists. The page stays loaded. After remounting, call `show(bounds)` and then `getState()` to restore the toolbar.
- Background slots keep a 1280×800 viewport; the active slot follows `setBounds`. Switching slots applies the bounds to the newly shown view.
- When the window closes, every slot's view, its WebContents and all IPC handlers are destroyed.

#### Layout tokens

Layout calls and state events cross between two processes, so either side can see a late one. `createLayoutClock()` in `browser-layout.ts` tags every `show`, `hide` and `setBounds`. The token is a separate argument, never part of `bounds`.

- `epoch` identifies one renderer's sequence, a string of 1–64 characters. `seq` is a positive integer that rises with every call. `viewport` is `innerWidth` and `innerHeight` when the bounds were measured.
- A `show` or `setBounds` whose `seq` is not higher than the last accepted one of the same epoch does nothing; `show` still resolves with the current state. A new epoch, or no token, is always accepted.
- `hide` always hides, even with an old or malformed token. On the other two calls a malformed token rejects.
- If the window changed size after the measurement, the main process moves the bounds from `viewport` to the present size. While developer tools are open it uses the content size at the time of the call instead, because docked tools shrink the renderer's viewport.
- Every state carries the last accepted token as `layoutToken`. The renderer ignores `visible: false` from the epoch of its last `show` with a lower `seq`. Any other `visible: false` is a real hide by the main process, and the renderer lays out again.
- A main-frame navigation or a crash of the app renderer hides the view and forgets the accepted token.
