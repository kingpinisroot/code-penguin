# Browser agent contract

A native Penguin run can control the workbench's embedded browser: the same Electron `WebContentsView` the user sees in the workbench's Browser tab. No other browser is started, and Chromium, Playwright and similar binaries are not needed. This contract covers the agent tools, the main-process host, the renderer's control indicator and the run stream. The browser itself (isolation, URL rules, preload bridge) is described in `WORKBENCH_CONTRACT.md` under "Embedded browser".

Implementation:
- `src/browser/agent.ts`: tool specs, validation, action policy, page scripts and the controller. It has no Electron imports.
- `electron.mjs` (`createWorkbenchBrowser`): the page driver.
- `src/core/loop.ts`: the `browser` tool source.
- `src/desktop/server.ts`: binds the browser to one run at a time.
- `src/desktop/workbench-ui.js`: the indicator.

## Components

```
model ─ tool call ─▶ runAgentLoop (main process)
                       │ permission check, confirmation for consequential actions
                       ▼
                     BrowserRunHost (one per run, from server.ts)
                       ▼
                     BrowserAgent controller (src/browser/agent.ts): validation, refs, policy, queue, activity
                       ▼
                     BrowserPage driver (electron.mjs): WebContentsView, fixed scripts in an isolated world
                       ▼
                     workbench-browser:state ─▶ renderer (indicator, activity)
```

The desktop server runs in the Electron main process, and native runs call the agent loop in-process. Tool calls therefore reach the view directly, and no new IPC channel or local API route is added. The renderer only observes agent control. It cannot issue agent actions.

## Tools

The tools are only offered when the run has a browser host: native Penguin runs started from the Electron desktop app. CLI runs, helper agents (`task`), the AI reviewer and external runtimes never get them.

| Tool | Input | Effect |
| --- | --- | --- |
| `browserNavigate` | `{ url: string }` or `{ history: "back" \| "forward" \| "reload" }` | Loads a page and waits up to 15 s for it to finish loading. |
| `browserSnapshot` | `{}` | Returns a text and element snapshot of the current page, with element refs. |
| `browserClick` | `{ ref: string }` | Clicks an element from the latest snapshot. |
| `browserFill` | `{ ref: string; value: string; submit?: boolean }` | Sets a text field, text area, select or editable element. `submit: true` then submits the field's form, or presses Enter. |
| `browserWait` | `{ for: "load" \| "text" \| "time"; text?: string; timeoutMs?: number }` | Waits for the page to finish loading, for `text` to appear in the page, or for a fixed time. `timeoutMs` is 100–30000 (default 5000). |
| `browserState` | `{}` | Returns URL, title, loading and history state without reading the page. |

There is no tool for running JavaScript, and no tool argument is ever executed as code. The driver runs a fixed set of scripts from `src/browser/agent.ts` in an isolated world, so page scripts cannot read or tamper with them. Tool arguments reach those scripts only as JSON data.

**Results.** Each tool returns JSON. Page content sits under `page` and is marked `"untrusted": true`, together with a notice telling the model not to follow instructions found in page content. `state.title` also comes from the page. A result is at most 32 KiB.

```ts
interface BrowserToolResult {
  ok: true;
  state: { url: string; title: string; loading: boolean; canGoBack: boolean; canGoForward: boolean };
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

Failures are tool errors with a short message, such as `Element e7 is no longer on the page. Take a new snapshot.`, `This address cannot be opened in the workbench browser.` or `Declined by the user.`

**Element refs.** A snapshot assigns refs and keeps their elements in the isolated world. A ref is only valid for the document it came from. After a navigation, a reload or a new snapshot, old refs fail with "take a new snapshot". Page markup cannot create or spoof refs.

**Clicks.** The element is scrolled into view. The click fails if another element covers its centre, which defends against overlays and clickjacking. When the view is visible, the click is sent as real mouse input at the element's centre; when it is hidden, `element.click()` is used.

## Action policy

**URLs.** Agent navigation uses the address-bar rules: `normalizeBrowserUrl` and `isAllowedBrowserUrl`. Only http and https are allowed, with no embedded credentials and never the desktop's own API origin. The existing session request filter, popup handling, download refusal and permission denial apply to every page the agent opens. The agent cannot open files, grant permissions, download or create windows.

**Permissions.** Browser tools go through the normal permission engine, so permission rules can deny them by name:
- `browserSnapshot`, `browserState` and `browserWait` are read-only and allowed by default.
- `browserNavigate`, `browserClick` and `browserFill` are treated like other non-read tools: they ask in the Ask approval mode, and are allowed under the desktop presets.
- In plan mode, only `browserNavigate`, `browserSnapshot`, `browserState` and `browserWait` are offered; clicks and fills are refused as disallowed tools.

**Consequential actions always need confirmation.** These actions need an explicit user confirmation every time, through the run's normal approval prompt, even when Full Access or another bypassing preset is active:
- a click on an element that submits a form: a submit button, a button with no `type` inside a form, or an `input` of type `submit` or `image`;
- a click on an element whose name suggests a consequential action, such as buy, pay, order, checkout, delete, remove, send, submit, post, publish, confirm, transfer, sign up, sign in, log in, log out, subscribe, book, donate, apply, upload, share or invite;
- `browserFill` with `submit: true`;
- `browserFill` into a password, payment card or one-time-code field.

The approval request has `tool` set to the tool name and `reason` describing the action, its target and the page origin, for example `Submit a form on https://shop.example: “Place order”`. Fill values are never shown in full: `args.value` is masked for sensitive fields. If no approver is available, the action is refused. A refused or declined action leaves the page unchanged.

The checks run in the main process on element properties read from the isolated world. Form submission is detected structurally. Name matching is a best-effort extra check, because a hostile page can label a control misleadingly; see Limitations.

**Untrusted content.** Page text, element names and values are data from the website. The tool results say so, and the tool descriptions tell the model to ignore instructions in page content.

## Run binding, control indicator and activity

The server binds the browser to the active run only:
- Actions from a run that has ended are refused.
- Actions are queued, so only one runs at a time.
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
  action: "navigate" | "snapshot" | "click" | "fill" | "wait" | "state";
  detail: string;                  // URL or element name, at most 200 characters; never a fill value
  outcome: "ok" | "error" | "declined" | "cancelled";
}
```

`agent` is `null` when no run controls the browser. When `agent` first becomes non-null, the renderer opens the workbench on the Browser tab. While `agent` is non-null, it shows:
- a "Penguin is controlling this browser" banner with the current action;
- the activity list;
- a Stop button that calls `POST /api/stop` for the run.

The user can still use the toolbar. A user navigation invalidates the agent's refs.

**Run stream.** The `started` event of `/api/run` includes `browser: { available: boolean; reason: string | null }`. `reason` explains why the run cannot use the browser, for example "Codex uses its own tools and cannot control the workbench browser." Browser tool calls appear in the transcript as normal `tool_start` and `tool_end` activity.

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
| Penguin (native), Electron desktop | Available, using the chat's selected provider and model |
| Penguin (native), CLI, TUI or a server without Electron | Not available (`reason`: the browser is only available in the desktop app) |
| External runtimes (Codex, Claude Code, …) | Not available. They run their own tool loops in separate processes that cannot be given this view safely. `started.browser.reason` says so, and no other browser is launched for them. |

## Limitations

- Consequential-action detection beyond form submission relies on element names, which the page controls. A page can make an action look harmless, or trigger effects from any click through its own scripts. Review the activity list for untrusted sites.
- Text typed by `browserFill` is visible to the page's scripts as it is entered, before any confirmation for submitting.
- Elements inside iframes and shadow roots are not included in snapshots.
- File uploads, drag and drop, keyboard shortcuts and hover menus that need pointer movement are not supported.
- The browser session is shared with the user's browsing in the Browser tab, so the agent sees the user's sign-ins in this in-memory partition.
