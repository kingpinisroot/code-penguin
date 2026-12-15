# Desktop runtimes

Use the composer’s model picker to switch runtimes while idle. The chat keeps its ID, draft, title and transcript. Each switch adds an expandable handoff divider and starts a fresh segment. Choose the active segment’s model and effort in the picker. Earlier messages retain their original runtime badges.

| Runtime | Connection | Permissions |
| --- | --- | --- |
| Code Penguin | Existing native agent loop and configured model providers | Penguin’s approval policy and sandbox |
| Codex | Local `codex app-server` over standard input and output | Read Only, Workspace Write or Full Access, mapped to the Codex sandbox. Penguin checks the returned sandbox before sending a prompt. Command escalations require Full Access and a positive decision. Workspace file-change approvals require a validated target. |
| Antigravity | Local `agy acp --sandbox` over standard input and output | Penguin applies the selected preset to the agent’s permission requests: Read Only permits read-like tools, Workspace Write limits tools to the workspace, Full Access removes the terminal sandbox. Persistent grants require a separate explicit decision. The vendor’s own rules still apply. |

Install the official CLI for the external runtime you want to use. Sign in with `codex login` or `agy acp --login`. Penguin does not read OAuth token files, pass native provider secrets to these CLIs, or prompt for a vendor API key. Both runtimes must be discoverable through your system path or `~/.local/bin`.

- [Codex App Server documentation](https://learn.chatgpt.com/docs/app-server)
- [Antigravity ACP documentation](https://antigravity.google/docs/cli/acp/)

## Handoffs

Stop a running turn and wait for it to finish before switching. Selecting another runtime shares up to 12 KiB of text with that destination. Expand the divider to review the saved summary. Penguin extracts the goal, lines about decisions and open tasks, recent messages and tool outcomes from the selected transcript. The extraction uses keyword matching and can miss implicit decisions. Excerpts have visible truncation markers. Private reasoning, attachment bytes, tool arguments and vendor protocol messages are excluded.

A vendor receives a read-only acknowledgement request on a new thread, which can consume vendor tokens. Penguin declines interactive grants during this request. A native segment uses the same summary as context on the next turn. Switching back to a vendor creates another fresh thread. Follow-ups within a segment resume only that segment’s thread.

A rejected, timed-out or failed handoff keeps the prior segment active. The destination may have received the summary before a failure. Review the error before retrying. Full Access requires confirmation for each destination, even when the previous segment already had it.

## Session and execution boundaries

Penguin locks the local session while a runtime is active. Starting a follow-up resumes the existing vendor thread and sends only the new turn. It never automatically retries an external turn after connection loss because the runtime may have executed tools before it disconnected. Partial received text and available reasoning are saved. The Stop button sends the vendor cancellation request and closes a connection that fails to acknowledge it.

The workspace folder is required for external chats. A project with custom sandbox read or deny paths stays on Penguin. Read Only for Antigravity is a Penguin-enforced permission policy, not an OS read-only sandbox. Full Access removes the vendor sandbox and is confirmed in the composer before selection; it runs with your account’s full privileges. The vendors’ runtime-specific tools and data-access rules continue to apply. Earlier segments are read-only. The active Penguin segment can regenerate its own replies. Editing and branching remain available in single-runtime Penguin chats.

Codex publishes its models and configurable efforts through `model/list`. Automatic effort follows the advertised model default. The first Antigravity turn uses the runtime’s selected settings. Later turns can change the model and reasoning through the options advertised by that ACP session. After a model switch, the runtime supplies the new model’s supported reasoning choices. The context gauge displays reported context usage when the runtime publishes both counts and labels native local estimates accordingly.

## Capabilities and MCP

The Desktop capability inventory indexes skill, plugin, MCP, and hook metadata from their existing configuration owners. Inventory queries omit skill instructions, shell hook commands, and credentials. Availability reflects the stored configuration and compatibility checks. Use **Check connection** for a fresh connection to a single enabled MCP server, or **Check connections** to check all of them. The results list tools and, when advertised by the server, resource names. Resource discovery does not open or download the resources.

Catalog entries are curated from vendor and maintainer documentation. Saving a catalog entry leaves it disabled until the user enables it. GitHub supports browser OAuth when its hosted endpoint advertises OAuth, and can also use a personal access token. Filesystem, pgEdge PostgreSQL, Playwright and Chrome DevTools require an installed server. The desktop MCP UI can try OAuth for any configured HTTP server. The authorization server must advertise MCP OAuth metadata and either support dynamic client registration or have a public client ID configured on that MCP server. Penguin uses PKCE and state validation, stores access and refresh tokens in the desktop credential store, and refreshes tokens when needed. If a server does not advertise OAuth, configure its API key or bearer token instead. Slack may require a registered Slack app; Google Drive may require an AI-agent OAuth client. Vendors’ native MCP configuration remains available in the corresponding CLI.

An enabled HTTPS MCP server configured in the desktop app can be explicitly shared with Antigravity. Penguin decrypts its credential immediately before opening the ACP session and sends it through the local protocol transport. The installed ACP peer must advertise HTTP MCP support. Codex manages its own MCP connections, hooks, plugins and vendor skills. A user can separately opt configured Penguin skills into Codex. The adapter sends those instructions as additional user text on each turn. Changing the skill requires a new opt-in. Disabling it stops future injection. Earlier messages remain in the vendor thread.

Native MCP connections receive periodic health checks during a run. A failed transport invalidates its tool inventory. Reconnection initializes a new client with the original sandbox and credentials. Concurrent discovery shares one reconnect attempt. Failed calls are never automatically repeated. Tool and resource change notifications invalidate discovery for the next request.

Resource-capable servers with eligible listed resources expose `mcp__<server>__read_resource`. Pass `{"id":"<opaque ID>"}` using an ID from its tool schema. The client only sends `resources/read` for an exact match in the current bounded listing. It excludes local file URIs, embedded credentials and inline data. It accepts up to 16 text blocks for that same URI, redacts secrets and marks output truncated at 32 KiB. Discovery returns at most 100 resources across four pages. Resource contents are untrusted tool output and pass through the normal permission and hook path.

## Desktop API

Use the existing desktop token and same-origin mutation checks. The optional `projectId` selects the project. Capability choices are scoped to workspace and runtime. They do not enable a globally disabled integration, grant plugin permissions or establish project trust.

| Request | Response |
| --- | --- |
| `GET /api/runtimes` | `descriptors` includes all runtimes, their session and model sources, policies, features, MCP routing, installation and steering support. The legacy `runtimes` list still contains the external choices. |
| `GET /api/runtimes/<runtime>/models` | `models` and `source`. Codex and Antigravity are both `catalog`. Antigravity probes `agy acp --sandbox` (initialize, `session/new` with no MCP servers, close; 15 s timeout; cached 60 s per workspace; concurrent requests share one probe; failures are not cached, and RPC -32000 means "Sign in with the official Antigravity CLI using agy acp --login."). With `session=<id>`, the chat's saved session configuration marks its current model as default with its efforts, and is returned alone if the probe fails. ACP lists efforts only for the current model; other models report `efforts: []` (use `default`). |
| `GET /api/bootstrap` | `capabilities.activeByRuntime` gives active counts. `activeCount` remains the Penguin count. |
| `GET /api/capabilities` | Inventory metadata. Add `runtime=codex` for active entries, or `runtime=codex&includeInactive=true` to inspect every decision. |
| `PATCH /api/capabilities` | Send `{"runtime":"codex","id":"skill:guide","enabled":true}`. Returns `saved` and the resolved `entry`. A blocked change returns HTTP 409. Refresh the list after changes because dependent entries may change too. |
| `POST /api/sessions/:id/runtime` | Send `runtime`, optionally `runtimeSelection` (model and effort, plus an optional native provider) and `permissionPreset`. Full Access requires both `permissionPreset: "full-access"` and `confirmFullAccess: true`. Returns the updated session. HTTP 409 `session_busy` means this chat has an active run; 429 `run_limit` means the window is full. |
| `GET /api/sessions/:id` | `runtimeSegments` lists public runtime IDs, labels, start event indexes and settings. The active segment is last. Vendor thread IDs remain private. Timeline entries carry `runtime` and dividers have `runtimeHandoff: true`. |
| `POST /api/run` | Omit `runtime` to use the active segment. A different `runtime` on a normal prompt hands the chat off in the same turn, with the switch endpoint's guards (see `src/desktop/RUN_TURNS_CONTRACT.md`, "Runtime handoff in one turn"); continue and regenerate cannot switch. `started` includes `runtime`, `permissionPreset`, effective `policy` and `handoff`. |
| `POST /api/approval` | Send `id` and boolean `allow`, optionally the owning `runId` from the `approval` event. Structured replies are described below. An expired ID, or one that belongs to another run, returns HTTP 409 `approval_expired`. |

The capability `status` describes its owner configuration. The resolved `state` is `active`, `disabled`, `unsupported` or `vendor-managed`. Use `toggleable` and `reason` to explain choices. Reasons include `user`, `opt-in`, `dependency`, `conflict`, `untrusted`, `disabled`, `incompatible`, `missing-permission`, `vendor` and `runtime`. Antigravity only receives servers already approved for sharing. A vendor-managed entry does not imply that the vendor has installed it.

## Events and interactions

The internal event union delivers `session`, `configuration`, `start`, `text`, `reasoning`, `activity`, `usage`, `message`, `preview`, `status`, `notice` and one `terminal` event. A snapshot replaces prior text. The HTTP stream keeps the existing `message_start`, `message_delta`, `message_reasoning`, `message`, `model_usage`, tool events, status, steering and result names. Append `delta` or replace with `text` for the supplied `responseId`. Reported usage may include `cachedInputTokens` and `reasoningOutputTokens`. These are subsets of the input and output totals.

A terminal state of `completed`, `cancelled` or `failed` maps to the existing single `finished` event. A clean stop has `code: 0` and `stopped: true` without an error notice. A failure has a nonzero code. Vendor turn errors are redacted. Live messages retain the full text and reasoning. Saved messages show explicit markers when the 64 KiB JSONL record limit or session reasoning budget is reached. The local mirror records vendor turn IDs when available. It warns after an uncertain turn and asks before sending the same prompt again.

Interactive requests are queued as `approval` events and paired with `approval_closed`. Missing or expired decisions fail closed. A standard tool decision remains a boolean. For additional kinds use the following reply fields.

| `kind` | Payload and decision |
| --- | --- |
| `input` | Read `args.questions`. Supply `answers` mapping question IDs to arrays of strings. Only requested IDs are forwarded. |
| `elicitation` | Inspect `args.mode`, `serverName`, schema or URL. Supply a `content` object for an accepted form. URL mode requires an explicit decision and does not launch a browser. |
| `permission` | An ACP persistent grant requires both `allow: true` and `remember: true` in Full Access. A one-time answer cannot grant persistent access. |

Codex permission grants expire after the current turn. Restricted sessions deny shell sandbox escapes, broad roots, remote environments, network grants, unsafe paths and unsupported filesystem selectors. Vendor processes still rely on their own sandbox and authentication. Penguin can validate paths and grants presented to it, but cannot apply its native file filters to every internal vendor operation.
