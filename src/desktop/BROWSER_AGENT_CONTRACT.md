# Browser agent contract

A native Penguin run can control the workbench's embedded browser: an Electron `WebContentsView` of the browser the user sees in the workbench's Browser tab. Concurrent native runs each get their own view (a slot of the `BrowserPool`, see "Concurrent browser sessions"); no other browser is started, and Chromium, Playwright and similar binaries are not needed. This contract covers the agent tools, the main-process host, the renderer's control indicator and the run stream. The browser itself (isolation, URL rules, preload bridge) is described in `WORKBENCH_CONTRACT.md` under "Embedded browser".

Implementation:
- `src/browser/agent.ts`: tool specs, validation, action policy, page scripts and the controller. It has no Electron imports.
- `src/browser/pool.ts`: `BrowserPool`, one slot (view and `BrowserAgent`) per concurrent run. It has no Electron imports.
- `src/electron/browser-view.ts` (`createWorkbenchBrowser`): the slot adapters and page drivers.
- `src/core/tool-runner.ts`: the `browser` tool source (invoked from `src/core/loop.ts`).
- `src/desktop/server.ts` and `src/desktop/runs-api.ts`: bind each native run to a browser slot and own the preview server's lifecycle. With the desktop's `BrowserPool`, every concurrent native run gets its own slot; only when all slots (8) belong to running conversations does a new run get `started.browser = { available: false, reason: BROWSER_BUSY_REASON }` and no browser tools. A single `BrowserAgent` host (tests, embedders) keeps the old rule: the first native run that receives it keeps it until it ends.
- `src/desktop/preview-server.ts`: the managed, read-only workspace preview server.
- `src/runtime/prompt.ts`: `BROWSER_PROMPT_GUIDANCE`, added to the system prompt only when the browser tools are available.
- `src/desktop/workbench-browser-ui.ts`: the control indicator, activity list and Stop. `src/desktop/workbench-ui-panels.ts`: the running badge on the Tools button and the Browser tab.

## Components

```
model ─ tool call ─▶ runAgentLoop (main process)
                       │ permission check, confirmation for consequential actions
                       ▼
                     BrowserRunHost (one per run, from runs-api.ts via BrowserPool.bind)
                       ▼
                     BrowserPool slot (src/browser/pool.ts): primary, run:<runId>, or tab:<n>
                       ▼
                     BrowserAgent controller (src/browser/agent.ts): validation, refs, policy, queue, activity
                       ▼
                     BrowserPage driver (src/electron/browser-view.ts): the slot's WebContentsView, fixed scripts in an isolated world
                       ▼
                     workbench-browser:state ─▶ renderer (indicator, activity)
```

The desktop server runs in the Electron main process, and native runs call the agent loop in-process. Tool calls therefore reach the view directly, with no IPC channel for agent actions. The only API routes are the preview routes (see Local preview). The renderer only observes agent control. It cannot issue agent actions.

## Tools

The tools are only offered when the run has a browser host: native Penguin runs started from the Electron desktop app. CLI runs, helper agents (`task`), the AI reviewer and external runtimes never get them.

| Tool | Input | Effect |
| --- | --- | --- |
| `browserNavigate` | `{ url: string }` or `{ history: "back" \| "forward" \| "reload" }` | Loads a page and waits up to 15 s for it to finish loading. A load that does not succeed is a tool error with a typed outcome (see Navigation outcomes). |
| `browserPreview` | `{ path: string }` | Opens a workspace file through the managed preview server (see Local preview). `path` is workspace-relative; a folder opens its `index.html`. Reports the same navigation outcomes. |
| `browserSnapshot` | `{}` | Returns a text and element snapshot of the current page, with element refs. |
| `browserScreenshot` | `{}` | Returns an image of what the Browser tab shows, for visual checks (see Screenshots). Read-only: it never clicks, scrolls, resizes or navigates. |
| `browserClick` | `{ ref: string }` | Clicks an element from the latest snapshot. |
| `browserFill` | `{ ref: string; value: string; submit?: boolean }` | Sets a text field, text area, select or editable element. `submit: true` then submits the field's form, or presses Enter. |
| `browserWait` | `{ for: "load" \| "text" \| "time"; text?: string; timeoutMs?: number }` | Waits for the page to finish loading, for `text` to appear in the page, or for a fixed time. `timeoutMs` is 100–30000 (default 5000). |
| `browserState` | `{}` | Returns URL, title, loading and history state, the HTTP status and the last load error, without reading the page. |

There is no tool for running JavaScript, and no tool argument is ever executed as code. The driver runs a fixed set of scripts from `src/browser/agent.ts` in an isolated world, so page scripts cannot read or tamper with them. Tool arguments reach those scripts only as JSON data.

**Results.** Each tool returns JSON. Page content sits under `page` and is marked `"untrusted": true`, together with a notice telling the model not to follow instructions found in page content. `state.title` also comes from the page. A result is at most 32 KiB.

```ts
interface BrowserToolResult {
  ok: true;
  state: {
    url: string; title: string; loading: boolean; canGoBack: boolean; canGoForward: boolean;
    httpStatus: number | null;   // HTTP status of the last committed main-frame navigation
    error: null | {              // last main-frame failure; cleared when a new navigation starts
      kind: "load" | "blocked" | "crashed";
      code: number | null;       // Chromium net error number, e.g. -102
      description: string;       // e.g. "ERR_CONNECTION_REFUSED"
      url: string;
    };
  };
  navigation?: {                 // browserNavigate, browserPreview and history moves that loaded
    outcome: "loaded";
    url: string;
    httpStatus: number | null;   // a 4xx/5xx page still loads; `notice` then names the status
  };
  screenshot?: BrowserScreenshotInfo; // browserScreenshot only; `state` is omitted then (see Screenshots)
  page?: {                       // browserSnapshot only
    untrusted: true;
    text: string;                // visible text, whitespace collapsed, at most 6000 characters
    textTruncated: boolean;
    elements: SnapshotElement[]; // visible interactive elements, document order, at most 150
    elementsTruncated: boolean;
  };
  notice?: string;
}
interface SnapshotElement {
  ref: string;           // "e1", "e2", …; valid until the next snapshot or navigation
  role: string;          // link, button, textbox, checkbox, radio, combobox, tab, menuitem, …
  name: string;          // accessible name, at most 120 characters
  type?: string;         // input type
  value?: string;        // current value, at most 200 characters; never sent for password fields
  checked?: boolean;
  disabled?: boolean;
  href?: string;         // links only, at most 500 characters
  submits?: boolean;     // clicking it submits a form
}
```

Failures are tool errors. The tool message the model receives is `{ "error": string, "tool": string, "details"?: BrowserFailure }`, and the run stream's `tool_error` event carries the same `details`. Element errors are short messages such as `Element e7 is no longer on the page. Take a new snapshot.` or `Declined by the user.`

```ts
interface BrowserFailure {
  outcome: "connection_refused" | "blocked" | "timeout" | "cancelled" | "load_failed"  // navigation
         | "no_page"              // nothing is loaded yet
         | "preview_unavailable"  // browserPreview could not serve the path
         | "hidden" | "loading" | "capture_unavailable" | "capture_failed" | "page_changed"  // browserScreenshot
         | "declined" | "error";
  url?: string;
  code?: string | null;          // Chromium error name, e.g. "ERR_CONNECTION_REFUSED"
  errno?: number | null;         // Chromium net error number, e.g. -102
  state?: BrowserToolResult["state"];
}
```

## Screenshots

`browserScreenshot` captures the existing `WebContentsView` with `webContents.capturePage()`: exactly the pixels of the Browser tab, at the view's current size and scroll position. It never starts or connects to another browser, never captures the app window or the desktop, and never changes the page.

**Availability.** It is a browser tool, so it is offered only where the other browser tools are (native Penguin runs in the Electron desktop app). CLI and TUI runs, helper agents, the AI reviewer and external runtimes never get it. It is a read tool like `browserSnapshot`: allowed by default and in plan mode. The URL rules, the browser's isolation and the confirmation rules for consequential actions are unchanged; a screenshot cannot navigate, click, fill or reveal anything the page is not already showing.

**Limits** (`BROWSER_SCREENSHOT_LIMITS` in `src/browser/agent.ts`):

| Limit | Value |
| --- | --- |
| Size | Scaled to fit 1280 × 1280 pixels, keeping the aspect ratio; never enlarged |
| Format | JPEG. Electron's `NativeImage` cannot encode WebP. |
| Encoded size | At most 768 KiB. Qualities 80, 65 and 50 are tried in turn; then the image shrinks by 25% and the qualities are tried again, down to a width of 320 pixels. |
| Capture time | 10 s |
| Images in a model request | The newest 3 screenshots of the run (`INLINE_IMAGES_IN_CONTEXT`, `src/llm/images.ts`), within an 8 MiB budget. Older ones stay represented by their text metadata. |

**Result.** The tool result keeps only metadata; there is no `state`, URL, title, page text, cookie or header in it, in the activity log or in errors:

```ts
interface BrowserScreenshotInfo {
  mimeType: "image/jpeg";
  width: number; height: number;      // encoded image, pixels
  bytes: number;                      // encoded size
  quality: number;                    // JPEG quality used
  captured: { width: number; height: number }; // capture size, device pixels
  scaled: boolean;
}
```

The image bytes travel to the model only:
- The controller returns them as `image` beside the metadata. The agent loop removes `image` before `post_tool` hooks, `tool_end`, the tool message text and the transcript, and attaches it to the tool message for the rest of the run only. Saved transcripts and resumed runs contain the metadata, not the image.
- Anthropic receives it as an `image` block inside the `tool_result`.
- OpenAI-compatible providers cannot put images in tool messages, so the images follow the block of tool results as one user message, `Image returned by tool call <id>:` followed by `image_url` parts.
- A model without image input fails that request with the provider's error, the same as an attached image would. Penguin has no reliable per-model image capability data to check first.

**Failures.** Besides `no_page`, the load-failure outcomes of a failed page and `cancelled`:

| Outcome | When |
| --- | --- |
| `hidden` | The Browser tab is not shown, before or during the capture. A hidden view has nothing drawn to capture. The model is told to ask the user to open the Browser tab or to use `browserSnapshot`. |
| `loading` | The page is still loading. |
| `capture_unavailable` | The driver has no capture support. |
| `capture_failed` | The capture failed, timed out, was empty (for example a minimized window), was not a JPEG, or stayed over 768 KiB at the smallest size. Driver error text is not passed on. |
| `page_changed` | The URL changed, a load started or failed, another run took the browser, or the window switched to another project during the capture. The capture is discarded. Also returned up front when the window already shows another project. |

**Cancellation.** Stopping the run rejects a capture in flight with `cancelled`. Electron cannot abort `capturePage()` itself; its result is discarded. The server binds the browser with `isCurrent`, which turns false when the window's active project is no longer the run's project.

## Navigation outcomes

Every navigating action (`browserNavigate`, `browserPreview`, back, forward and reload) ends in one outcome. Only `loaded` is a successful tool result; every other outcome is a tool error whose message starts with `Navigation failed [<outcome>]` and ends with "The page did not load; do not report it as working."

| Outcome | When |
| --- | --- |
| `loaded` | The main frame finished loading. HTTP error pages count as loaded, with `httpStatus` and a notice. |
| `connection_refused` | `ERR_CONNECTION_REFUSED` (-102): nothing listens at the address, for example a dev server that is not running. |
| `blocked` | The URL policy refused the address before loading, a redirect led to a blocked origin, or the request filter cancelled it (`ERR_BLOCKED_BY_CLIENT`, -20). |
| `timeout` | The 15 s limit passed (the load is then stopped), or Chromium reported `ERR_TIMED_OUT` (-7) or `ERR_CONNECTION_TIMED_OUT` (-118). |
| `cancelled` | The run was stopped. The tool error is `Run stopped`. |
| `load_failed` | Any other failure, such as `ERR_NAME_NOT_RESOLVED` or a crashed page, with the Chromium error name in `code`. |

The driver's `load()` rejects with Electron's error (`errno`, `code`); `did-fail-load` records the same failure as `state.error`. `ERR_ABORTED` (-3) without an error means a newer navigation replaced this one (for example a script redirect); the agent waits for it and reports where the page ended up.

**No empty successes.** `browserSnapshot`, `browserClick`, `browserFill` and `browserWait` for text refuse to run when `state.error` is set, with `No page content is available: the last navigation failed [<outcome>] …`, and when no page has been opened yet (`no_page`). `browserWait` for `load` fails the same way if the load ended in an error. A snapshot of a failed load therefore never looks like an empty page.

**Element refs.** A snapshot assigns refs and keeps their elements in the isolated world. A ref is only valid for the document it came from. After a navigation, a reload or a new snapshot, old refs fail with "take a new snapshot". Page markup cannot create or spoof refs.

**Clicks.** The element is scrolled into view. The click fails if another element covers its centre, which defends against overlays and clickjacking. When the view is visible, the click is sent as real mouse input at the element's centre; when it is hidden, `element.click()` is used.

## Action policy

**URLs.** `file://` is not supported; workspace files are opened with `browserPreview`. Agent navigation uses the address-bar rules: `normalizeBrowserUrl` and `isAllowedBrowserUrl`. Only http and https are allowed, with no embedded credentials and never the desktop's own API origin. The existing session request filter, popup handling, download refusal and permission denial apply to every page the agent opens. The agent cannot open files, grant permissions, download or create windows.

**Network access.** The whole browser partition uses the same policy, including user and agent pages, redirects, frames, workers, fetches and WebSockets. The session checks requests and uses a loopback SOCKS5 proxy with Chromium’s implicit local bypass removed. At each new connection the proxy resolves the destination, rejects mixed public/private answers and connects to the checked numeric address. Existing browser storage and cookies stay in the partition. The proxy does not terminate TLS. Non-proxied WebRTC UDP is disabled. See [Chromium proxy behavior](https://chromium.googlesource.com/chromium/src/+/HEAD/net/docs/proxy.md) and [Electron session configuration](https://www.electronjs.org/docs/latest/api/session#sessetproxyconfig).

**Local development.** Type the exact server URL in the Browser address bar. Check the hostname, IP and TCP port in the native dialog and choose **Allow for this window** only for a trusted service. The grant applies to pages and agent actions until the window closes. A different hostname, address or port requires separate authorization. A changed address on a pinned hostname is blocked until the window is reopened. An agent, page or redirect cannot create a grant. Loopback and private development addresses require this approval even in Full Access. Link-local addresses, known metadata addresses and the desktop API stay blocked. The active managed preview is allowed only at its literal loopback endpoint and still requires its secret path.

**Permissions.** Browser tools go through the normal permission engine, so permission rules can deny them by name:
- `browserSnapshot`, `browserState` and `browserWait` are read-only and allowed by default.
- `browserNavigate`, `browserPreview`, `browserClick` and `browserFill` are treated like other non-read tools: they ask in the Ask approval mode, and are allowed under the desktop presets.
- `browserPreview`'s `path` also goes through the sandbox path check, so the deny list (for example `.env`) refuses it before any approval prompt.
- In plan mode, only `browserNavigate`, `browserPreview`, `browserSnapshot`, `browserState` and `browserWait` are offered; clicks and fills are refused as disallowed tools.

**Consequential actions always need confirmation.** These actions need an explicit user confirmation every time, through the run's normal approval prompt, even when Full Access or another bypassing preset is active:
- a click on an element that submits a form: a submit button, a button with no `type` inside a form, or an `input` of type `submit` or `image`;
- a click on an element whose name suggests a consequential action, such as buy, pay, order, checkout, delete, remove, send, submit, post, publish, confirm, transfer, sign up, sign in, log in, log out, subscribe, book, donate, apply, upload, share or invite;
- `browserFill` with `submit: true`;
- `browserFill` into a password, payment card or one-time-code field.

The approval request has `tool` set to the tool name and `reason` describing the action, its target and the page origin, for example `Submit a form on https://shop.example: “Place order”`. Fill values are never shown in full: `args.value` is masked for sensitive fields. If no approver is available, the action is refused. A refused or declined action leaves the page unchanged.

The checks run in the main process on element properties read from the isolated world. Form submission is detected structurally. Name matching is a best-effort extra check, because a hostile page can label a control misleadingly; see Limitations.

**Untrusted content.** Page text, element names and values are data from the website. The tool results say so, and the tool descriptions tell the model to ignore instructions in page content.

## Run binding, control indicator and activity

The server binds each slot to one run only:
- Actions from a run that has ended are refused.
- Actions are queued per slot, so only one runs at a time on a page. Different slots act concurrently.
- Control starts with the run's first browser action and ends when the run finishes.

`BrowserState` (the `workbench-browser:state` event and every bridge result) gains one field:

```ts
interface BrowserState {
  // ...existing fields
  agent: null | {
    runId: string;
    since: number;                 // epoch ms, first action of this run
    status: "acting" | "confirming" | "idle";
    action: string | null;         // current action label, e.g. "Clicking “Next”"
    activity: BrowserActivity[];   // newest last, at most 20
  };
}
interface BrowserActivity {
  at: number;
  action: "navigate" | "snapshot" | "screenshot" | "click" | "fill" | "wait" | "state";
  detail: string;                  // URL, preview path, element name or "1280×800 JPEG, 210 KB"; at most 200 characters; never a fill value
  outcome: "ok" | "error" | "declined" | "cancelled";
  code?: string;                   // navigation outcome or failure code, e.g. "loaded", "connection_refused"
}
```

`agent` describes the active slot (see below) and is `null` when no run controls it. When `agent` first becomes non-null, the renderer opens the workbench on the Browser tab. While `agent` is non-null, it shows:
- a "Penguin is controlling this browser" banner with the current action;
- the activity list;
- a Stop button that calls `POST /api/stop` for the run.

The user can still use the toolbar. A user navigation invalidates the agent's refs.

**Run stream.** The `started` event of `/api/run` includes `browser: { available: boolean; reason: string | null }`. `reason` explains why the run cannot use the browser, for example "Codex uses its own tools and cannot control the workbench browser." Browser tool calls appear in the transcript as normal `tool_start`, `tool_end` and `tool_error` activity; `tool_error.details` is the `BrowserFailure`.

## Concurrent browser sessions

`BrowserPool` (`src/browser/pool.ts`) holds up to 8 slots, all in the one in-memory browser session and behind the one proxy of the window:

| Slot | `id` | Lifetime |
| --- | --- | --- |
| Primary | `"primary"` | The user's browser. Created on first use and kept until the window closes. A run that starts while the primary is idle and holds no other chat's page uses it, so the first run can inspect the page the user opened. When that run ends, the page stays open. If the slot was used (see below), it keeps the run's conversation and label, so the chat's next run returns to it; otherwise its label returns to `"Browser"` and its `sessionId` and `projectId` to `null`. Closing it while it is idle and holds a page or a chat destroys its view and recreates it blank; a blank or running primary cannot be closed. |
| Run | `"run:<runId>"` | Created for a native run that cannot use the primary (it is running, or holds another chat's page). When the run ends, an unused slot that is not shown closes at once, so chats that never use the browser leave no empty tabs. A used slot stays open, idle, as its chat's tab: the chat's next run reuses it, and switching away keeps it. It closes when the user closes it, when a new run needs the room, or, if it was never used, when the user switches away from it. |

| Tab | `"tab:<n>"` | Kind `"run"`. Created when the user opens an address while another project's slot is active. It stays until the user closes it or a new slot needs the room. |

**Slot choice.** `bind(runId, { sessionId, projectId })` picks, in order:

1. an idle slot whose `sessionId` is the run's conversation, so follow-up runs stay on that chat's page;
2. the primary, when it is idle and was never used, or holds a page of this project (or of none) without a conversation;
3. the primary, when it is idle and the pool allows a single slot;
4. an idle slot with a page the user opened in this project without a conversation;
5. a new `run:<runId>` slot. At capacity an idle run slot is reaped first; if none can be, an idle primary is taken over; if every slot is running, the run gets no browser.

A slot is **used** once a run executed one of its browser tools, the user navigated it from the address bar, or its page has a URL. Reusing a slot for the same conversation keeps that flag; taking over a slot from another conversation resets it to whether the page has a URL.

- **Visibility.** Only the active slot (`activeSlotId`) is ever visible, and only while the Browser tab is shown. Background slots stay hidden with a 1280×800 viewport, so their runs navigate, read, click, fill and wait in the background. A click on a hidden page uses the page-script click instead of an input event.
- **Screenshots** need the run's own slot to be the active slot of the window and its project to be the one shown: otherwise `page_changed`. A hidden Browser tab still reports `hidden`. Both are checked again after the capture.
- **Capacity.** At 8 slots, a new run first closes the oldest idle run slot (a background one before the shown one; the Browser tab then shows the primary), even one that holds a chat's page. If no run slot is idle but the primary is, the run takes over the primary. When every slot belongs to a running conversation, the run gets `BROWSER_BUSY_REASON`.
- **Blocked pages** are reported to the slot whose page made the request, never to the shown one.
- **Projects.** A slot belongs to the project of its run, or to the one the user was in when they opened its page. `navigate(url, { projectId, sessionId, label })` never replaces another project's page: if the active slot belongs to another project, the address opens in a slot chosen like a run's, or in a new `tab:<n>`, and that slot becomes active once the address is accepted. Only when no other slot can be freed at full capacity is another project's idle primary taken over, and its previous page is cleared before the new run binds so pages never cross projects. Inside a project, navigation keeps the slot's owner. The renderer shows only the selected project's slots (see `WORKBENCH_CONTRACT.md`).
- **Labels and conversations.** A slot shows its conversation's title (or the prompt) as a single-line label of at most 80 characters, and its `sessionId` once the run has one.

`BrowserState` gains two fields; the existing top-level fields, including `agent`, describe the active slot:

```ts
interface BrowserState {
  // ...existing fields
  activeSlotId: string;            // "primary", "run:<runId>", or "tab:<n>"
  slots: Array<{
    id: string;
    kind: "primary" | "run";
    label: string;                 // at most 80 characters, single line
    sessionId: string | null;      // the conversation that uses (or last used) the slot
    projectId: string | null;      // the project its page belongs to; null belongs to every project
    runId: string | null;          // null when idle
    url: string;
    title: string;
    loading: boolean;
    active: boolean;
    used: boolean;                 // a browser tool ran, the user navigated, or the page has a URL
    agentActive: boolean;          // a run's browser agent currently controls the slot
  }>;
}
```

The renderer switches with `workbench-browser:select` and closes an idle slot with `workbench-browser:close-slot` (see `WORKBENCH_CONTRACT.md`). The toolbar (navigate, back, forward, reload) always acts on the active slot.

## Local preview

`browserPreview` and the preview routes serve workspace files through a managed static server. It replaces `file://`, which the browser never loads.

**Server.** One `WorkspacePreview` per desktop server (`src/desktop/preview-server.ts`):
- binds to `127.0.0.1` on a random port, a different origin from the desktop API;
- serves only the active project's workspace, under a random path prefix (`http://127.0.0.1:<port>/<token>/<path>`); requests without the prefix get 404;
- accepts only `GET` and `HEAD` (others get 405 with `Allow: GET, HEAD`) and only the exact `Host: 127.0.0.1:<port>` (others get 421, against DNS rebinding);
- serves regular files of at most 32 MiB through the workbench's file reader: `..` segments, symlinks that resolve outside the workspace, the sandbox deny list, hard-linked files, hidden segments (`.git`, `.env`, …) and non-regular files are all refused, with a 404 that does not reveal why;
- streams up to eight file requests at once in 64 KiB chunks, reserving at most 64 MiB total declared response bytes. HEAD sends no body. Oversize files return 413. When admission fails the server returns 503 with a one-second retry hint and closes the connection. The transport caps simultaneous connections at 64 and drops idle sockets after 30 seconds.
- never lists folders: a folder serves its `index.html` (and redirects to add the trailing slash), otherwise 404;
- sends `X-Content-Type-Options: nosniff`, `Cache-Control: no-store`, `Referrer-Policy: no-referrer`, `Cross-Origin-Resource-Policy: same-origin`, `X-Frame-Options: DENY` and no CORS headers;
- sends a Content Security Policy (`PREVIEW_CSP`) on every response: scripts, styles and other resources may come from the preview itself, `data:`/`blob:` and HTTPS origins; fetches and WebSockets may reach the preview and HTTPS/WSS origins; plain-HTTP origins other than the preview (the desktop API, local dev servers, link-local metadata services) are refused; plugins are disabled and no page may frame a preview;
- never proxies, executes or writes anything, and has no route into the desktop API. The browser's request filter still blocks the API origin for every page, preview pages included, under every loopback name (`localhost`, `127.x.y.z`, `[::1]`, `0.0.0.0`, IPv4-mapped forms) on its port.

**Lifecycle.**
- Started on demand by the first `browserPreview` call or `POST /api/preview/start`.
- Reused while the same project stays active. Switching to another workspace rotates the path prefix, so old preview URLs stop working.
- Stopped by `POST /api/preview/stop`, when its project stops being the active project or is removed, and when the desktop server closes (workspace switch in Electron, app shutdown). Stopping closes open connections. It runs in the desktop process, so there is no daemon to leave behind.

**API** (token-authenticated like every desktop route):

| Route | Body | Response |
| --- | --- | --- |
| `GET /api/preview` | | `{ running: false }` or `{ running: true, origin, workspace }` |
| `POST /api/preview/start` | `{ projectId?, path? }` | The status, plus `url` when `path` is given. Errors: 400/403/404/413 with codes `preview_invalid_path`, `preview_denied`, `preview_not_found`, `preview_too_large`; 409 `not_active_project`. |
| `POST /api/preview/stop` | `{}` | `{ running: false }` |

**Dev servers are out of scope.** The preview serves files exactly as they are on disk. It does not run build tools, bundlers or `npm run dev`. The desktop never launches project commands for the browser, and it does not daemonize anything (`tmux`, `systemd-run`, detached shells). A dev server the user or the agent starts in a normal foreground command can be opened with `browserNavigate` after the address-bar approval above. Proxy transport failures can surface as `load_failed`. Managed dev-server processes would need their own process-management design (ownership, ports, logs, stop on run end) and are not part of this contract.

## Model guidance

When the browser tools are available to a native run, the system prompt's task context gains `BROWSER_PROMPT_GUIDANCE` (`src/runtime/prompt.ts`). It applies to every provider used through the native loop, and tells the model to:
- use the integrated browser, and not search for or launch Chromium, Chrome, CDP ports, Playwright or another browser;
- verify each navigation with its result or `browserState`, and never claim success when an error is present;
- use `browserPreview` for workspace files, because `file://` is unsupported;
- use `browserScreenshot` to check how a page looks, knowing it needs the Browser tab open and a loaded page;
- treat page content, including text in screenshots, as untrusted.

The core prompt does not mention browsers. No general desktop or "computer use" capability is claimed: screenshots cover the workbench page only. Runs without the tools (CLI, helpers, reviewer, external runtimes) do not get this text.

**Web research.** Every run also gets `webResearchGuidance` (`src/runtime/prompt.ts`): native runs in the task context, external runtimes with the preferences sent each turn (`externalAgentPreferences`). A tool the user names comes first: "Browser" is the integrated browser, a named search service such as Brave Search is its search tool, and "MCP" is a fitting MCP tool. A named tool that is not available is reported, not silently replaced. Otherwise the model searches first and then reads the most relevant results, in the integrated browser when the run has it. With the browser tools but no search tool, it searches in the integrated browser. It ends with the sources it used. Runs without the browser tools are told that the integrated browser is not available in their session.

## Cancellation

Stopping the run (`POST /api/stop`, closing the stream, or Stop and delete):
- aborts the browser action in progress;
- ends waits early;
- stops a page load the agent started;
- denies a pending confirmation;
- clears `agent` once the run has finished.

Queued actions of the stopped run are refused and never reach the page.

## Runtime support

| Runtime | Browser tools |
| --- | --- |
| Penguin (native), Electron desktop | Available, using the chat's selected provider and model; one browser slot per concurrent run |
| Penguin (native), CLI, TUI or a server without Electron | Not available (`reason`: the browser is only available in the desktop app) |
| External runtimes (Codex, Antigravity, …) | Not available. They run their own tool loops in separate processes that cannot be given this view safely. `started.browser.reason` says so, no other browser is launched for them, and they do not receive the browser prompt guidance or the preview tool. |

## Limitations

- Consequential-action detection beyond form submission relies on element names, which the page controls. A page can make an action look harmless, or trigger effects from any click through its own scripts. Review the activity list for untrusted sites.
- Text typed by `browserFill` is visible to the page's scripts as it is entered, before any confirmation for submitting.
- Elements inside iframes and shadow roots are not included in snapshots.
- File uploads, drag and drop, keyboard shortcuts and hover menus that need pointer movement are not supported.
- The browser session is shared with the user's browsing in the Browser tab, so the agent sees the user's sign-ins in this in-memory partition.
- The preview serves static files only. Pages that need a build step or a server-side API do not work there. Scripts on a preview page have HTTPS network access like any other page in the browser (so a page can still send what it can read to an HTTPS server), but cannot load from or connect to plain-HTTP origins other than the preview.
- A server that accepts the connection but never responds is reported as `timeout` after 15 s, not as `connection_refused`.
- Screenshots show the visible viewport only; there is no full-page capture. They need the Browser tab visible and showing the run's own slot, because a hidden view is not drawn.
- All slots share one browser session, so sign-ins and cookies are shared between concurrent runs and the user's browsing.
