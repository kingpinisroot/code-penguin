# Runtime Comparison

**Scope:** `src/runtime/*`, `src/desktop/external-runs.ts`, `src/desktop/server.ts`, `src/cli.ts`, `src/core/loop.ts`
**Verified against:** official Codex App Server docs + generated 0.177.1 TypeScript schema (`codex app-server generate-ts`, written to `/tmp` only), ACP v1 specification, and `codex --version` / `agy --version` / help output.

Classification used: **Fully implemented**, **Partially implemented**, **Unsupported**, **Not verified**.

---

## Capability matrix

| Capability | Penguin (native) | Codex (App Server) | Antigravity (ACP) |
|---|---|---|---|
| Transport | In-process agent loop | JSON-RPC stdio, `codex app-server --listen stdio://` | JSON-RPC stdio, `agy acp --sandbox` |
| Runtime lifecycle | Fully | Partially (one turn per process; no daemon reuse) | Partially (one session per process; no `session/close`) |
| Authentication | Fully (provider env/keyring) | Partially (vendor-owned; `account/read` check only, no login flow) | Partially (vendor-owned; `-32000` mapped to a login hint, `authMethods` ignored) |
| New session / thread | Fully | Fully (`thread/start`) | Fully (`session/new`) |
| Resume / continuation | Fully (JSONL session) | Fully (`thread/resume` + `excludeTurns`) | Partially (`session/resume`, or `session/load` with replay ignored) |
| Streaming assistant text | Fully | Fully | Fully |
| Streaming reasoning | Fully | Partially (only `item/reasoning/summaryTextDelta`; `item/reasoning/textDelta` ignored) | Partially (`agent_thought_chunk` only) |
| Tool call activity | Fully | Partially (items mapped to a flat activity) | Partially (tool_call/update; only text content) |
| Tool result delivery | Fully | Partially (aggregated output only) | Partially (text content only) |
| Approval requests | Fully | Partially (file changes only; commands always declined; permissions/elicitation/user-input unhandled) | Partially (`allow_once`/`reject_once` only) |
| Permission policy mapping | Fully (PermissionEngine + sandbox) | Partially (Read Only / Workspace Write; vendor sandbox) | Minimal (runtime-managed) |
| Cancellation | Fully | Partially (interrupt then kill; often surfaces as an error) | Partially (cancel notification then kill; often surfaces as an error) |
| Error handling | Fully-ish | Partially (`turn.status` only; `turn.error` dropped) | Partially |
| Recovery after disconnect | Fully (resume/continue) | Partially (manual resume; no retry by design) | Partially (manual resume) |
| Usage metadata | Fully | Partially (last input/output/total; cached and reasoning tokens ignored) | Partially (context used/size; cost ignored) |
| Model discovery | Partially (provider `/models`) | Fully (`model/list`) | Partially (config options only after a session exists) |
| Model selection | Fully | Fully | Partially (`session/set_config_option`) |
| Reasoning effort | Partially (metadata/manual) | Fully (`model/list` efforts) | Partially (`thought_level` config option) |
| Image input | Fully | Partially / Not verified (`inputModalities` ignored; data URL accepted?) | Partially (only when `promptCapabilities.image`) |
| MCP servers from Penguin | Fully | Unsupported (vendor config owns MCP) | Partially (HTTP(S) only, explicit share) |
| Skills from Penguin | Fully-ish | Unsupported | Unsupported |
| Hooks from Penguin | Fully | Unsupported | Unsupported |
| Plugins from Penguin | Fully | Unsupported | Unsupported |
| Fork / edit / regenerate / undo | Fully | Unsupported (vendor-owned) | Unsupported (vendor-owned) |
| Attachments | Fully | Partially (current message images only; saved chat attachments ignored) | Partially (same) |
| Context window reporting | Partially | Partially (`modelContextWindow` when published) | Partially (`usage_update.size`) |
| Sandbox enforcement | Fully (Penguin Bubblewrap) | Partially (vendor Codex sandbox) | Partially (vendor Antigravity sandbox) |
| Session persistence | Fully | Partially (local mirror + vendor thread ID) | Partially (local mirror + ACP session ID) |
| Subagents | Fully-ish | Unsupported (Codex `collabToolCall` ignored) | Unsupported |
| Plan mode | Fully | Unsupported (`plan` items ignored) | Unsupported (`plan` updates ignored) |
| Multiple concurrent runs | One per desktop window, lease-protected | One per desktop window | One per desktop window |

---

## Codex specifics (verified against the generated schema)

**Implemented correctly**
- `initialize` + `initialized`, `account/read {refreshToken:false}`.
- `thread/start` / `thread/resume {excludeTurns:true}` with valid `cwd`, `sandbox` (`SandboxMode`), `approvalPolicy` (`AskForApproval`), `approvalsReviewer` (`ApprovalsReviewer`) and `model`.
- `ThreadStartResponse.sandbox.type` check is legitimate: the schema really returns a `SandboxPolicy` union (`readOnly` / `workspaceWrite` / …).
- `turn/start` with `input`, `model`, `effort`; `turn/interrupt`; `thread/unsubscribe`.
- Notification names and payload shapes: `turn/started`, `turn/completed`, `item/agentMessage/delta`, `item/reasoning/summaryTextDelta`, `item/started|completed`, `thread/tokenUsage/updated`.
- File-change approval params (`threadId`, `turnId`, `itemId`, `grantRoot`) and response `{decision}`; `accept`/`decline` are valid values.
- Command approval response `{decision:"decline"}` is valid.

**Gaps**
1. **RUNT-02** Command executions are always declined. Codex's shell tool can therefore never obtain an escalation, even for a benign command the sandbox blocked. `item/permissions/requestApproval`, `mcpServer/elicitation/request` and `item/tool/requestUserInput` receive JSON-RPC `-32601` from the client.
2. **RUNT-03** `turn/completed` status `failed` is collapsed into a generic message; `turn.error` is never read. A user-interrupt and a real failure are conflated.
3. **RUNT-04** Only reasoning *summaries* are streamed; raw reasoning (`item/reasoning/textDelta`) is discarded. `TokenUsageBreakdown.cachedInputTokens`, `cacheWriteInputTokens` and `reasoningOutputTokens` are ignored. `Model.inputModalities` is ignored before sending image inputs.
4. **RUNT-05** `UserInput.text` is sent without `text_elements`, which the generated 0.177.1 type declares as required (the docs example omits it, so server-side defaulting is plausible but unverified). Images are sent as `data:` URLs; the schema allows `url` or `fileId`, and `localImage` is an alternative that avoids moving bytes through the protocol.
5. **RUNT-06** Thread start/resume/model list/setup requests use the generic 20 s RPC timeout; a request timeout rejects without sending `turn/interrupt`, then the finally kills the CLI while the vendor thread may still be running.
6. **RUNT-14** `model/list` is requested with `limit:100` and `nextCursor` is ignored, so a large catalog is silently truncated.

## Antigravity specifics (verified against ACP v1)

**Implemented correctly**
- `initialize` with `protocolVersion: 1`, `clientCapabilities`, `clientInfo`; rejects a different negotiated version.
- `session/new`, `session/resume`, `session/load` parameter shapes.
- `session/set_config_option {sessionId, configId, value}` and the complete `configOptions` response.
- `session/prompt` content blocks (`text`, `image` when the capability exists); stop reasons `end_turn`, `max_tokens`, `max_turn_requests`, `refusal`, `cancelled` are handled.
- `session/cancel` notification; `usage_update {used,size}`; `tool_call`/`tool_call_update` text content; `session/request_permission` request/response (`selected` optionId or `cancelled`).
- HTTP MCP server shape `{type:"http", name, url, headers:[{name,value}]}` matches ACP exactly.

**Gaps**
1. **RUNT-07** Permission mapping only recognizes `allow_once`/`reject_once`; `allow_always`/`reject_always`-only offers become `cancelled`. The approval UI receives only the agent-authored `title` and `rawInput`, not `kind`, `locations` or content, contrary to ACP security guidance.
2. **RUNT-08** `rpc.disconnected` is not registered for Antigravity (Codex does register it). Cancellation stops the process after 2.5 s, which can turn a clean cancel into a transport error.
3. **RUNT-09** ACP updates ignored: `plan`, `plan_update`, `plan_removed`, `available_commands_update`, `current_mode_update`, `session_info_update`, `notice`, `compaction_*`, `user_message_chunk`, tool `diff`/`terminal` content, `cost`.
4. **RUNT-10** `session/load` replays history into a client that ignores it while not prompting (acceptable for a local mirror, but unverified for config state); `session/close` is never called even if advertised; `authMethods` are ignored; `systemPrompt` is not used when advertised.
5. **RUNT-06** `session/load`, `session/new`, `session/resume` and `set_config_option` use the 20 s default timeout; a long replay can fail.

## Native Penguin specifics

Native is the reference implementation for sessions, permissions, sandbox, streaming, tools, forks, variants, checkpoints and the TUI. It is the only runtime that participates in Penguin's capability registry, and the only one whose permission preset maps to the Penguin sandbox. Its weakness relative to the other two is architectural: it does not implement `AgentRuntime`, so every desktop runtime feature must be duplicated or branched around it.

---

## Bottom line

- Codex and Antigravity are genuinely integrated at the protocol level, but each covers a subset of its protocol.
- Native Penguin is the most complete runtime but the least integrated into the shared abstraction.
- The matrix has no column where all three are "Fully implemented" except text streaming.
