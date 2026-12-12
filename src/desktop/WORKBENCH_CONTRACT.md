# Desktop workbench contract

This is the backend and Electron contract for the right-side workbench: a read-only file viewer, Git changes and an embedded browser. There is no terminal. Field names, error codes and channel names are stable. Implementation: `src/desktop/workbench.ts`, `src/desktop/browser-policy.ts`, `electron.mjs` and `preload.cjs`.

## HTTP API

All four endpoints are `GET` requests to the local desktop server and need the usual `X-Penguin-Token` header. They are read-only: nothing writes to the workspace, the index or the repository.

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
| `invalid_parameter` | 400 | Bad `depth` or `staged`; `details.parameter` names it |
| `outside_workspace` | 403 | `..` segment, or the path or its symlink target is outside the workspace |
| `denied` | 403 | Protected path, `.git` internals, a hard-linked file or an unreadable file |
| `excluded` | 403 | Tree request for a generated or dependency folder |
| `not_found` | 404 | The path does not exist (diff: it does not exist and has no Git change) |
| `not_a_directory` | 400 | Tree request for a file |
| `not_a_file` | 400 | File or diff request for a folder; file request for a socket, FIFO or device |
| `binary_file` | 415 | Contains a NUL byte or is not valid UTF-8; `details.size` |
| `file_too_large` | 413 | Over the limit; `details: { size, limit }` |
| `not_a_git_repository` | 409 | Diff requested in a workspace that is not a Git repository |
| `git_unavailable` | 503 | `git` is not installed or not on `PATH` |
| `git_timeout` | 504 | A Git command took longer than 10 s; `details.limit` in ms |
| `git_failed` | 500 | Git returned an error, such as a repository owned by another user (`safe.directory`) |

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
  limits: { maxBytes: 1048576 };
}
```

The endpoint returns only regular UTF-8 text files of 1 MiB or less. A leading byte-order mark is removed. Use `modifiedAt` and `size` to tell whether a reopened file changed.

### `GET /api/git/status`

```ts
interface GitStatusResponse {
  projectId: string;
  repository: boolean;         // false: not a Git workspace; branch null, files []
  branch: null | {
    head: string | null;       // branch name; null when detached
    oid: string | null;        // commit id; null before the first commit
    upstream: string | null;
    ahead: number | null;      // null without an upstream
    behind: number | null;
  };
  files: GitStatusEntry[];     // Git's order: tracked changes by path, then untracked by path
  counts: { staged: number; unstaged: number; untracked: number; conflicted: number };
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

### Git safety

Git runs via `spawn("git", args)` with no shell. User input is passed only as a pathspec after `--` and is never used to build a command string. Git runs in the workspace with these settings:

- All inherited `GIT_*` environment variables are removed.
- `GIT_OPTIONAL_LOCKS=0`, so a read never refreshes the index.
- `GIT_LITERAL_PATHSPECS=1`.
- `GIT_TERMINAL_PROMPT=0`.

Repository settings that could run programs are disabled: `-c core.fsmonitor=false`, plus `--no-ext-diff` and `--no-textconv` on diffs. Each command is killed after 10 s or when it passes its output limit. Git's stderr is never returned, because it can contain absolute paths.

## Embedded browser (Electron)

The browser is an Electron `WebContentsView` layered over the renderer. The main process owns it, and the renderer controls it through `window.penguinDesktop.browser`. `webviewTag` stays disabled.

### Isolation

- It uses its own session, partition `penguin-workbench-browser`. The partition is in memory, so cookies and storage do not survive a restart and are never shared with the app.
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
| `show(bounds?)` | `BrowserState` | Creates the view on first use and shows it. Rejects if no bounds were ever supplied. |
| `hide()` | `BrowserState` | Hides the view and keeps the page loaded. |
| `setBounds(bounds)` | `undefined` | Repositions the view. Call it whenever the container moves or resizes. |
| `navigate(url)` | `BrowserState` | Address-bar input; see URL rules below. Resolves once navigation starts. Load progress and failures arrive as state events. |
| `back()` / `forward()` | `BrowserState` | Does nothing when not possible. |
| `reload()` | `BrowserState` | Does nothing before the first navigation. |
| `getState()` | `BrowserState` | Current snapshot. |
| `onState(callback)` | unsubscribe function | `callback(state: BrowserState)` on every change: loading, navigation, title, errors, show/hide. Call the returned function to remove the listener. |

IPC channels, for reference: `workbench-browser:{show,hide,set-bounds,navigate,back,forward,reload,get-state}` for invokes and `workbench-browser:state` for events. The main process rejects calls that do not come from the app's top frame and origin.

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
}
interface BrowserBounds { x: number; y: number; width: number; height: number }
```

**URL rules for `navigate`.** Input is trimmed and may not contain whitespace or be longer than 8192 characters. The scheme is added when missing:

- `localhost`, `127.x.x.x`, `0.0.0.0` and `[::1]` get `http://`.
- Anything else gets `https://`.

For example, `localhost:5173` becomes `http://localhost:5173/` and `example.com` becomes `https://example.com/`. Explicit `http(s)://` input is kept as written. Other schemes reject, including `javascript:`, `file:`, `data:`, `about:`, `chrome:`, `view-source:`, `ws:` and `mailto:`. Embedded credentials and the desktop's own origin also reject.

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
- When the window is resized, the main process re-clamps the last bounds to the new content size, so the view never extends past the window before the renderer's next `setBounds`.
- A renderer reload or project switch hides the view automatically, because the old container no longer exists. The page stays loaded. After remounting, call `show(bounds)` and then `getState()` to restore the toolbar.
- When the window closes, the view, its WebContents and all IPC handlers are destroyed.
