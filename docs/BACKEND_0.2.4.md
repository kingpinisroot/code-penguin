# Code Penguin 0.2.4 backend

The authenticated desktop API exposes native commands through the existing
`GET /api/commands` catalog. Send the original slash text as the `prompt` in
`POST /api/run`, with the current `session` and `projectId` when available.
Commands that do local work emit `command_result` and then `finished` over
NDJSON. Their results stay out of the model transcript. Unknown commands and
invalid arguments return HTTP 400 before streaming.

| Command | Behavior |
|---|---|
| `/compact`, `/compact off` | Enable earlier model-context compaction for the chat or restore the standard threshold. The saved transcript is retained. |
| `/fork [title]` | Create a separate chat using the existing summarized handoff and return `session.id`. |
| `/model`, `/model [provider] <model>`, `/model default` | Show the selection, override the run model for this chat, or clear that override. A saved provider accepts an ID from its saved model list. An explicit chat override takes precedence over the existing composer selection. |
| `/subagent [list]`, `/subagent <name> <task>` | List available helpers or request the existing `task` tool. Delegation uses the normal approval checks, sandbox, hooks, and streaming. The lead chat receives the helper result to summarize. |
| `/mcp [list\|catalog]` | Inspect configured servers or read catalog metadata. |
| `/plugins [list]` | Inspect installed plugins and their enabled and compatibility states. |
| `/save` | Return `exportSessionId` for the existing `GET /api/sessions/:id/export` Markdown download. |
| `/goal [text\|clear]` | View, set, or clear the chat goal. Future runs include the goal in the existing task context. |
| `/reasoning [default\|low\|medium\|high]` | View supported effort modes or save one for the current model. |
| `/continue [prompt]` | Resume through the existing continuation flow. |

`GET /api/sessions/:id` includes `settings` for the model override, reasoning,
goal, and compaction. Editing an earlier user message keeps the conversation ID,
settings, attachments, and variants of earlier responses. Later transcript
messages and their variants are replaced. Editing a past message does not
revert filesystem changes or other tool effects.

## Reasoning

`GET /api/reasoning?session=:id` reports `provider`, `kind`, `model`, `control`,
`modes`, `selected`, and `effective`. A saved effort unsupported by the
selected model reports `effective: "default"`. Without a session, optional `projectId`, `provider`, and
`model` select the preview target. A saved chat model override takes precedence.
`PATCH /api/reasoning?session=:id` with `{ reasoning }` saves the chat effort
and returns the same status shape. It accepts the same model selection hints
and checks support before saving.
`POST /api/run` and regeneration accept an optional top-level `reasoning` value
that overrides the saved chat effort for that run. Harness configuration can
provide a default in `model.reasoning`.

The initial model allowlist supports Chat Completions effort on selected OpenAI
o3, o4-mini, and GPT-5 models and Messages API output effort on Claude Sonnet 4.6
and Opus 4.6. A fallback route reapplies the same preference to its own model
and omits the field if it lacks support. `default` delegates effort to the
provider. The catalog does not infer reasoning support for generic compatible
endpoints. Claude effort does not enable adaptive thinking on its own.
[OpenAI reasoning guide](https://developers.openai.com/api/docs/guides/reasoning?api-mode=chat)
and [Claude effort guide](https://platform.claude.com/docs/en/build-with-claude/effort).

## Provider model lists

`POST /api/providers/:id/models/refresh` refreshes a saved desktop provider
using its keyring or environment credential and returns `{ id, models }`.
Discovery also runs on API key changes. Refresh retains explicit manual IDs and
models referenced by the default selection or fallback chain. Older saved lists
are treated as manual until edited. A failed explicit refresh leaves the
profile intact. If automatic discovery fails and a manual list is available,
saving the provider and key remains possible.

## MCP catalog

`GET /api/mcp/catalog?projectId=:id` returns curated categories and entries,
including documentation, installation metadata, logo references, permissions,
credentials required, and supported transports. An optional `catalogId` on a
configured server associates it with an entry. Installation status means a
matching enabled or disabled configuration exists. It does not check whether a
package is present or whether the server will pass runtime or sandbox checks.
The catalog contains no credentials and performs no installation, activation,
or server startup. Plugin lifecycle and MCP integration policy still use their
existing interfaces.
The initial entry follows the [Brave Search MCP server documentation](https://github.com/brave/brave-search-mcp-server).
The desktop bundles its [Brave icon from Simple Icons](https://github.com/simple-icons/simple-icons/blob/develop/icons/brave.svg)
so browsing the catalog can display it offline.

The desktop connection check uses the existing `POST /api/tools` stream. Its
`mcp_connection` events report `{ name, status }` for enabled servers, including
blocked policy and unavailable keyring credentials. A connected result records
the outcome of that check. The runtime closes the connection afterward.
