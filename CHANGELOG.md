# Changelog

Each section lists what changed in that release. Releases go up in steps of 0.0.1.

## 0.5.9

- The workbench Git panel can stage, unstage, commit, push and open a pull request in trusted projects. Push and pull request show what they will send first. Hooks run as in a terminal, and Penguin refuses force-pushes, signed commits and repositories whose own Git config names programs Git would run.
- Code blocks without a language are colored when they clearly are code. Command output stays plain.
- Hooks can have a name, and each hook in the list can show its command, so several hooks of one event stay apart.
- An installed theme can be removed even while it is in use: Code Penguin returns to its preset colors first.
- Theme import also takes T3 Code theme JSON. Penguin converts its colours, keeps the author and lists what it left out, such as custom CSS. A theme with a light and a dark variant becomes two themes.

## 0.5.8

- Delegated tasks run in the background. The lead agent keeps working or ends its turn, and Penguin hands it each result when the task finishes. The chat stays active until then. Agents can check a task with `task_status` and stop it with `task_cancel`.
- Each helper has its own row in the chat with its model, status, running time, latest progress or result, and Open and Stop buttons. The chat list shows how many helpers a chat is running.
- "Allow for this run" is narrower. A file tool is allowed again only for the same file, and an MCP call or other tool only with the same arguments. One approved write no longer lets the agent write anywhere in the workspace.
- A Penguin answer that you stop, or that fails midway, keeps the text streamed so far, marked as a partial answer. A failed or stopped turn now also shows after a reload.
- Background results appear as a short Code Penguin line that you can expand, not as your own message.
- Penguin reads `AGENTS.md` and `PENGUIN.md` from the git root down to the project folder, and from each folder it works in. A folder with neither file contributes its `CLAUDE.md` or `GEMINI.md`.
- Search also finds words inside earlier messages, not just chat titles.
- Web addresses in messages and in the composer show as chips with the site's logo, such as GitHub or npm. The logos ship with Penguin, so nothing is loaded from the web.
- Ctrl+F (Cmd+F on macOS) finds text in the open chat.

## 0.5.7

- Codex runs under Penguin’s permission profiles in Read Only and Workspace Write. Its commands see only the project: other folders and the sign-ins of every tool stay hidden. Under Workspace Write they get a private temp folder. Codex keeps its own shell.
- Turn desktop notifications for waiting approvals and finished runs on or off in Settings → Notifications, and choose whether approvals play a sound.
- During a run, Queue after run and Stop stay on the composer’s toolbar row instead of wrapping below it.
- Fetch models in Add provider and Edit provider lists what an endpoint offers for the entered key. Search the list and check the models you want; nothing is saved until you save the provider. A saved key is only used for its own base URL.
- Gemini API models work without editing their IDs: Fetch models and Refresh model list show them without the `models/` prefix, and a model saved with it is sent without it.
- Gemini models can use tools through Google’s OpenAI-compatible API. Penguin used to drop their tool calls, which left an empty reply. If a model does send nothing, the chat now says so.
- While Claude Code, Codex, OpenCode or Antigravity works, the chat shows their notices, such as why Fast mode is off.
- Agents ask for API keys, tokens and passwords with a private form in the chat instead of having you paste them. Penguin, Claude Code, OpenCode and Antigravity get only the names: Penguin’s shell sets the value for one command, removes the exact value from tool output, and keeps it in memory for that chat until Code Penguin quits. An eye button shows what you typed.
- Turn on Fast mode for Codex and Claude Code, and Ultracode for Claude Code, in the model picker. Both are off by default and saved per chat. The picker shows what Fast mode costs: Claude bills it as usage credits, not through your plan.
- A Claude Code turn waits for its workflows and background agents instead of ending while they run.
- Penguin’s own tools have readable names in every agent’s activity, such as “Checked available agents and models” instead of `orchestrator_capabilities`.
- Settings → Overview puts what needs attention first, marks ready and restricted states with icons, and lists changed settings in compact columns.
- A short message of yours keeps a small bubble instead of stretching to the width of its buttons.
- Icons sit in the middle of their buttons, such as the three dots on model cards.

## 0.5.6

- Claude Code, OpenCode and Antigravity run shell commands in Penguin’s sandbox under Read Only and Workspace Write, in chats and in delegated tasks. Commands inside the project run without approval. Other folders and sign-ins stay hidden.
- Penguin’s file tools no longer read the sign-ins of Claude Code, Gemini and Antigravity, or OpenCode.
- Every model follows one rule for web research. A tool you name, such as the Browser, Brave Search or an MCP tool, comes first. Otherwise the model searches, reads the best results and lists its sources.

## 0.5.5

- Ask Penguin about earlier decisions in the same project. The `conversationSearch` tool returns short excerpts with their chat titles and IDs. As with other tool results, excerpts can be sent to the active model.
- Choose Boreal Moss or Coral Dawn in the theme gallery, or mix the Grove and Clay palettes with Lime and Coral accents.
- Open the context indicator by the composer or go to Settings → Models & Providers → Usage & Limits to view chat token usage or subscription limits. The Limits view shows reported usage and reset times when available. API rate limits remain separate.
- Bash commands, JSON and common status lines now use theme colors in tool details. The elapsed timer for a long tool chain updates without scanning every call.
- Long runs keep your whole task when Penguin compacts older messages. Compaction now follows the context size instead of a fixed count of 80 messages.
- The catalog adds Skill Creator, Math Olympiad, Remotion and HyperFrames. Seven more model families have icons.

## 0.5.4

- Long runs with many tool calls stay responsive: new output no longer restyles the whole window.
- Scrolling no longer shows repeated, misplaced or missing parts of the window on Wayland with NVIDIA.
- The default model and the run defaults share one card, and Quick setup offers suggested models beside your providers instead of in the Catalog.

## 0.5.3

- Review hooks by source and choose whether a new hook runs in this project or all projects.
- Choose optional GitHub permissions, compare MCP runtime availability and navigate chats from the left margin in narrower windows.
- Run sandboxed shells and hooks in projects that contain Electron `.asar` archives, and see model, tool and sandbox time per run.

## 0.5.2

- Use the entire Settings row and press Escape twice in the composer to stop a run.
- Code actions now sit together on the right. Chat trims trailing blank lines and shows whole seconds after the first second.

## 0.5.1

- **Voice input.** Dictate in the composer with the microphone or `Ctrl+Shift+D`. Speech is recognized on your computer with a model you download once, and the text lands in the draft. See [Voice input](docs/VOICE_INPUT.md).
- **Subagents.** Each working subagent shows what it is doing and since when, and can be stopped without ending the run.
- **Chat minimap.** One dash per question at the left edge of the chat; point at it for a preview, select it to jump there.
- **Models.** Remove a model from its card menu in Settings → Models.

## 0.5.0

- **Long conversations.** The desktop reuses unchanged turns and remembers where you were reading when you switch chats. Repeated code snippets have independent wrap, collapse and height settings.
- **Subagent scheduling.** In Settings → Agent, choose 1–4 simultaneous delegates per run. The default is four. On a smaller machine, start with one or two. Up to 16 additional requests wait in order.
- **Plugins.** In Plugins → Catalog, filter by OpenAI / Codex or Claude Code. You can also install from a folder or repository. Review the requested permissions and any skipped components before enabling a plugin.
- **Storage.** Older messages in large chats move to adjacent history files. Back up the entire sessions directory before upgrading. Older versions only see the newest part of a segmented chat. Export a full conversation in 0.5.0 before downgrading.
- **MCP transports.** Legacy SSE servers are refused with a message. Use stdio or a Streamable HTTP endpoint.
- **Custom gateways.** If you used a vendor key implicitly with a third-party endpoint, set `model.apiKeyEnv` explicitly to the variable intended for that endpoint.
