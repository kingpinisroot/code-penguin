# Slice A backend contract (Astra UI handoff)

Contract version: **1** (`version` field on every new response). Additive changes keep the version; a breaking change bumps it. Existing `/api/sessions/*` routes and their payloads are unchanged.

All routes need the desktop token header (`X-Penguin-Token`); non-GET routes also need the desktop `Origin` and `Content-Type: application/json`. Errors use the existing body `{ error, code?, details? }`. Codes introduced here: `invalid_parameter` (with `details.parameter`), `invalid_cursor`, `invalid_id`, `not_found`, `busy` (another desktop operation is running), `session_busy` (the thread has an active run lease), `pending_tool_calls`, `external_runtime` (operation must happen in the Codex/Antigravity runtime).

Event indexes everywhere are positions in the session's event list **excluding the header line**, the same indexes the existing `/api/sessions/:id` payload exposes as `events`.

## 1. Threads (resume picker)

### `GET /api/threads`

Query: `limit` (1–100, default 50), `cursor`, `q` (≤200 chars, all terms must match title, first prompt, last message, id or tags), `archived` = `exclude` (default) | `include` | `only`, `pinned` / `unread` = `true` | `false`, `parent` (session id: list direct branches), `projectId`, `sort` = `updated` (default) | `created`.

```jsonc
{ "version": 1, "total": 12, "nextCursor": "eyJ2Ijox…" /* or null */,
  "items": [ThreadSummary] }
```

`ThreadSummary`:

```jsonc
{ "id": "…", "title": "…", "createdAt": "ISO", "updatedAt": "ISO", "workspace": "/abs/path", "projectId": "…",
  "model": "…", "messageCount": 6, "runtime": "penguin" | "codex" | "antigravity",
  "parentSessionId": "…", "parentSessionDeleted": true, "branchType": "fork" | "edit" | "regenerate",
  "branchFromEventIndex": 3, "checkpointId": "…",
  "archived": false, "archivedAt": "ISO", "pinned": false, "tags": ["…"],
  "lastReadAt": "ISO", "unread": true,
  "preview": { "firstPrompt": "≤200 chars, redacted", "lastMessage": "≤200 chars, redacted", "lastRole": "user" | "assistant" } }
```

Optional keys are omitted when absent. Pagination is keyset on `(sortKey desc, id desc)`: threads created while paging appear at the top and never shift later pages. A cursor is bound to its filters and sort; reusing it with different filters returns 400 `invalid_cursor` and the UI should restart from page one. With `sort=updated`, a thread updated mid-paging can move to an earlier page; use `sort=created` where strict stability matters.

**Unread**: `unread = markedUnread || updatedAt > lastReadAt`. Sessions from before this change have no `lastReadAt` and count as read. New sessions start read. The UI marks a thread read when it is shown (see `/read`), including after a run finishes while the thread is open.

### `GET /api/threads/:id/preview`

```jsonc
{ "version": 1, "summary": ThreadSummary,
  "recent": [{ "eventIndex": 4, "role": "user", "text": "≤200 chars", "timestamp": "ISO" }],  // ≤6, oldest first
  "forkPoints": [1, 3, 5],      // valid eventIndex values for fork
  "revertPoints": [0, 2, 4],    // valid eventIndex values for revert (visible user messages)
  "canUndo": true, "canRedo": false,
  "resumable": true,            // false for external-runtime threads (fork/revert/inject/compact are refused)
  "compaction": CompactionBoundary,  // when one applies
  "children": ["…"] }           // direct branch ids
```

### `PATCH /api/threads/:id`

Body (all optional, unknown keys rejected): `title` (1–100 chars), `pinned`, `archived`, `read` (booleans), `tags` (≤16, each ≤40 chars of letters/digits/space/`._-`), `descendants` (boolean, only with `archived`: also archive/unarchive every descendant branch).
Response: `{ version, thread: ThreadSummary, updated: [ids] }`.

### `POST /api/threads/:id/read`

Body `{ "unread"?: boolean }`. Default marks read now; `unread: true` marks unread. Response `{ version, thread }`.

### `POST /api/threads/:id/fork`

Body `{ eventIndex?, title?, checkpointId? }`. Copies the selected prefix **verbatim** (no model call; the older `/api/sessions/:id/fork` that summarizes is unchanged). `eventIndex` must be in `forkPoints`; without it the whole visible conversation up to the last completed turn is copied. `checkpointId` (`[A-Za-z0-9._-]`, ≤128) links the branch to a workspace checkpoint; the backend stores it but does not restore files. Response 201 `{ version, thread }`.

### `POST /api/threads/:id/revert`

Body `{ eventIndex }` (must be in `revertPoints`). Hides that user message and everything after it. Events stay on disk marked `reverted: "undo"`; existing redo (`/undo`/`/redo` commands) restores them turn by turn; sending a new message discards the redo stack. Workspace files are not changed. Response `{ version, revertedEvents, prompt }`; `prompt` is the hidden user text, for pre-filling the composer.

### `POST /api/threads/:id/inject`

Body `{ role: "user" | "assistant", content }` (content ≤48 KiB). Appends a message without running the model; the event carries `injected: { source: "api" }`. Refused with 409 `pending_tool_calls` while the last assistant tool calls lack results. Response 201 `{ version, eventIndex }`.

### `POST /api/threads/:id/compact`

Body `{ force?, keepMessages?, focus? }`. Without `force`, only compacts when the thread has been idle for `compaction.idleMinutes` (default 10). Response:

```jsonc
{ "version": 1, "status": "compacted", "boundary": CompactionBoundary }
{ "version": 1, "status": "skipped", "reason": "not-idle" | "too-short" | "no-boundary" | "already-compacted" }
```

`CompactionBoundary = { version: 1, mode: "idle" | "manual", boundaryEventIndex, droppedMessages, focus? }`. The transcript is untouched: the next run's context starts at `boundaryEventIndex` (always a user message) with a marker telling the model how many messages were compacted plus the focus. Editing a message before the boundary drops the boundary automatically. Compaction does not change `updatedAt` or unread state.

### `DELETE /api/threads/:id?descendants=detach|delete`

`descendants` is **required** (400 without it).

- `detach`: only this thread is deleted. Its direct branches survive with `parentSessionDeleted: true`.
- `delete`: this thread and every descendant branch are deleted.

Nothing is deleted when any affected thread has an active run (409 `session_busy`, `details.sessions`). Run lease files go with their sessions. Workspace checkpoints and files are never touched. Response `{ version, deleted: [ids], detached: [ids] }`. The UI should confirm and show the descendant count from `preview.children` (recursively) first.

## 2. Usage

### `GET /api/threads/:id/usage`

```jsonc
{ "version": 1,
  "totals": SessionTokenUsage,           // unchanged existing shape: reported / estimated / legacy / availability
  "runs": [{ "eventIndex", "timestamp", "runtime", "provider"?, "providerName"?, "model"?, "actualModel"?,
             "reported": {…}, "estimated": {…}, "legacy"?: {…},
             "cache"?: { "readTokens"?, "writeTokens"?, "hitRate"?, "reportedResponses", "unreportedResponses" },
             "cost"?: CostEstimate, "durationMs"?, "turns"?, "stopReason"?, "rateLimits"?: RateLimitSnapshot }],
  "byModel": [{ "provider"?, "model"?, "runs", "reported", "estimated" }],
  "cache": { "readTokens"?, "writeTokens"?, "reportedRuns", "unreportedRuns" },
  "cost": { "status": "priced" | "partial" | "unknown", "currency"?, "amount"?, "pricedRuns", "unpricedRuns" },
  "attribution": [AttributionEntry],
  "rateLimits"?: RateLimitSnapshot }
```

Every recorded run counts, including discarded regenerations (they were billed). Token keys: `promptTokens`, `completionTokens`, `totalTokens`, `cachedInputTokens`, `cacheCreationInputTokens`, `reasoningOutputTokens`. A missing key means the provider did not report it; **render it as unknown, never as 0**.

**Cache**: copied from provider usage only (OpenAI `prompt_tokens_details.cached_tokens`, DeepSeek `prompt_cache_hit_tokens`, Anthropic `cache_read_input_tokens` / `cache_creation_input_tokens`). `hitRate` exists only when both prompt and cache-read counts were reported.

**Cost** (`CostEstimate = { status, currency?, amount?, pricedResponses, unpricedResponses, reasons[], priceSource: "user-config" }`): only computed from user-configured `cost.prices` and provider-reported tokens. `reasons` ⊂ `no-price`, `no-reported-usage`, `unpriced-cache-tokens`, `mixed-currency`. There is no built-in price table. Show `unknown` with the reason; for `partial`, show the amount as a lower bound.

**Attribution** (`AttributionEntry = { key, kind, id, calls, errors, durationMs, schemaTokens, instructionTokens, resultTokens, pluginId? }`), `kind` ∈ `runtime | skill | plugin | mcp | subagent | rule | builtin`. Token fields are **estimates of context contributed** (characters / 4): tool schemas sent with each request, instructions injected into the prompt, tool results returned. Label them "estimated context" and never add them to provider totals. `plugin:*` entries are roll-ups of capabilities a plugin contributed (do not sum them with their members).

### `GET /api/usage/rate-limits`

`{ version, providers: [{ providerId, providerProfileId?, model?, source: "provider-headers", observedAt, buckets: [{ name: "requests" | "tokens" | "input-tokens" | "output-tokens", limit?, remaining?, resetAt? }] }] }`, newest first. In-memory since app start, from OpenAI-style `x-ratelimit-*` and Anthropic `anthropic-ratelimit-*` headers. Empty when no provider sent them; show "not reported", not a guess.

## 3. Context

### `GET /api/context/repo-map?projectId&budget&focus=…`

`budget` 64–16384 tokens (default 1024); `focus` repeatable workspace-relative paths. Response `{ version, mapVersion, text, tokens, tokenBudget, files: [{ path, rank, symbols: [{ name, line, text }] }], totalFiles, truncated, fingerprint, cached }`. Deterministic for unchanged files and options. Excluded: symlinks, hidden files and folders, dependency/build folders, `.gitignore` matches (no negation), sandbox-denied paths, secret-looking files (`.env*`, keys, credentials, databases), files over 256 KiB, minified and `.d.ts` files. Constant initializers are never rendered.

### `GET /api/context/rules?projectId&path=…`

`path` repeatable workspace-relative paths, to preview which path rules would activate. Response `{ version, rules: [{ id, name, description, activation, paths, scope, source, bytes, active, omitted }] }`. Bodies are not returned.

Rule files: `<workspace>/.penguin/rules/*.md` (only when project instruction files are enabled) and `~/.penguin/rules/*.md`. Frontmatter: `description`, `paths` (or Cursor-style `globs`), `activation` = `always` | `path` | `agent` | `manual` (`alwaysApply: true` = `always`). Defaults: `path` with patterns, otherwise `always`. `agent` rules are listed by description and read by the model through the `loadRule` tool. Skills accept the same `paths:` frontmatter and are offered only once a matching path is touched. Inline rules are capped at 64 KiB.

## 4. Run stream and stored events

During a native run the existing SSE stream additionally emits `context` events:

```jsonc
{ "kind": "rules_activated", "rules": ["project:ts"], "message": "…" }
{ "kind": "compaction", "dropped": 24, "kept": 12, "reloaded": ["project:AGENTS.md", "rule:project:ts", "skills", "repo-map"],
  "focus": true, "message": "…" }
```

They never carry file contents. After compaction the loop re-reads `AGENTS.md`/`PENGUIN.md`, rules, skill descriptions and the repo map from disk and rebuilds the system prompt.

The run's `meta` usage event (`runUsageDetails` …) gains: `runtime`, `runCache`, `runCost`, `runAttribution`, `turnUsage` (≤100 per run: `{ turn, model?, reported, estimated, finishReason?, cacheHitRate? }`), `runCompaction` (`{ passes, droppedMessages, reloads }`), `activeRules`, `rateLimits`. External runtimes record `runtime` and, when reported, `rateLimits`. The session header gains `preview`, `lastReadAt`, `markedUnread`, `archived`, `archivedAt`, `pinned`, `tags`, `checkpointId`, `parentSessionDeleted`. Chat settings gain `compactFocus` (set with `/compact focus <text>`, cleared with `/compact focus`).

## 5. Configuration and CLI

```jsonc
{
  "compaction": { "thresholdMessages": 80, "keepMessages": 30, "thresholdTokens": 120000, "focus": "…", "idleMinutes": 10 },
  "cost": { "prices": { "openai/gpt-x": { "currency": "USD", "inputPerMillion": 2, "outputPerMillion": 8,
                                         "cachedInputPerMillion": 0.5, "cacheWritePerMillion": 2.5 } } },
  "context": { "repoMap": { "enabled": false, "tokenBudget": 1024, "exclude": ["fixtures/**"] }, "rules": { "enabled": true } },
  "telemetry": { "otel": { "enabled": false } }
}
```

`cost.prices` and `telemetry` are ignored from an untrusted project's `.penguin/settings.json`. CLI: `--repo-map[=TOKENS]`, `--no-repo-map`. Telemetry also turns on with `PENGUIN_OTEL=1` and off with `PENGUIN_OTEL=0`.

## 6. OpenTelemetry

Spans `penguin.run`, `penguin.llm.request`, `penguin.tool`, `penguin.compaction` go through `@opentelemetry/api` only when enabled **and** installed by the embedding app (the harness ships no SDK or exporter). Attributes are allowlisted identifiers, counts, durations and outcomes (GenAI semantic-convention names where they exist). Prompts, tool arguments and results, paths, error messages and credentials are never recorded; failures record only the error class name.

## 7. Not in this slice

- Idle compaction is exposed as an API; nothing schedules it automatically yet (a UI or timer must call `/compact` without `force`).
- No LLM-written summary at the compaction boundary; the marker is deterministic. Git-status snapshot and active-plan reload after compaction are not included.
- Repo map uses per-language patterns, not tree-sitter. Content changes that keep both size and mtime are only seen after an explicit invalidation (the loop invalidates paths it writes).
- Rate limits are held in memory (plus per-run events); 429 responses are not parsed for rate-limit headers.
- Checkpoint restore stays in the CLI (`penguin checkpoint`); forks only record `checkpointId`.
- No desktop UI, TUI picker or Debian packaging changes.
