# Changelog

Each section lists what changed in that release. Releases go up in steps of 0.0.1.

## Unreleased

- Agents can no longer change Git metadata or hooks with file edits either. This covers `.git`, bare and separate Git folders, the hooks folder Git really uses (also Husky's scripts) and project files your Git configuration includes. It applies to Penguin's own tools and to edits by Claude Code, Codex, OpenCode and Antigravity in Read Only and Workspace Write. Full Access is unchanged.
- When Penguin's agent commits, the project's Git hooks now run in the sandbox instead of directly on your computer. If a hook needs more, for example a tool in your home folder, the agent has to ask, and the card names the hooks. Push cards name the project's push hooks too. Your own global hooks, Full Access and commits in the Git panel work as before.
- Trusting a project now covers the hooks, skills, MCP servers and permission settings it has at that moment. When a pull, a merge or an agent's command changes them, Penguin shows what changed and starts no agent in the project until you trust the change or stop trusting the project. This also covers the files Claude Code, Codex, OpenCode and Antigravity read themselves. A project you trusted earlier can ask once after the update.

## 0.6.1

- Chats with Claude Code, Codex, OpenCode and Antigravity take files from outside the project, such as HTML, ZIP, images, videos and GIFs, and also pasted images. Each chat gets its own copies in `.penguin/attachments`, which Git ignores and which go away with the chat. Protected files such as `.env` are refused by name.
- A failed or stopped message no longer leaves its mark behind. Discard brings back the state of the turn before it, and a completed turn clears every earlier mark in the sidebar and the title bar.
- A chat warns about a shortened copy only when the answer itself was shortened. Long tool output and reasoning say so inside their details.
- The editor, file tree, Git panel, code blocks, messages, links, chat rows and the composer have their own right-click menus.
- Fixes: the retry notice shows again while a provider is retried, the effort buttons of a chat no longer stay locked after a change, search works without ripgrep and in a single file, a damaged `projects.json` no longer blocks the app, checkmarks in the model matrix are centered, and resizing the terminal while searching works.
- All application code is now TypeScript, and the large modules are split into smaller ones. Nothing changes in how you use the app.

## 0.6.0

- Git and Tools have their own buttons in the header and share the right side of the window. Each remembers its width, tab and scroll position.
- Opening Settings folds the right panel away and brings it back when you return.
- Ctrl+B hides the main sidebar completely, also from the command palette.
- Agents in the sandbox commit under your own Git name and email. Penguin never invents an identity.
- Agents can no longer change what Git runs or where it connects. They see a cleaned, read-only copy of each repository's config. Hooks, `info`, worktree links and the Git folder itself cannot be changed or replaced. Commits and your own hooks keep working.
- A tool can ask every time. Penguin then asks even in Full Access or with an allow rule and never remembers the answer. External runtimes do not get such tools.
- A new chat can get its own Git worktree on a `penguin/<chat>` branch, so several chats work on the same project without touching each other's files. The Git panel, file tree, search, preview and review follow the chat's worktree. You bring the work back with a push and a pull request. Removing a worktree asks first if it holds uncommitted or ignored files such as `.env`. Deleting a chat keeps its worktree and branch.
- In a worktree chat the sandbox shows only that worktree. The main checkout's files stay hidden, its `HEAD` and index are read-only, and Git folders with planted links are refused.
- Penguin's agent can commit, push and open pull requests with its own Git tools. A commit card shows the message, files and line counts. A push or pull request asks every time, also in Full Access, and the answer is never remembered. External runtimes do not get these tools.
- Penguin's agent can ask you up to four multiple-choice questions, and you can always answer in your own words. A question never counts as an approval.
- The Git panel stages and unstages single hunks or lines. Your files never change, and a diff that changed in the meantime is reloaded first.
- Settings has a Shortcuts page. Record your own combinations, see clashes, and reset one or all.
- A wallpaper can come from an image or from the embedded image of a T3 theme, with dim and blur. Only real PNG, JPEG, WebP, GIF and AVIF images are used; theme CSS is never applied.
- The Tools panel has a terminal. Each tab runs your shell in the chat's folder, with links, search and copy. Tabs survive a reload of the window, and Ctrl+J opens or hides the panel. Up to eight terminals run at a time and close with the app.
- Files open in an editor with syntax highlighting for common languages. Saving checks that the file has not changed on disk in the meantime and lets you keep yours or reload theirs. Closing the file or the app with unsaved changes asks first.
- Settings has a Background section. Code Penguin can keep running in the tray after you close the window and start hidden at login (installed Linux package).
- Styles are allowed only with a per-start nonce, so injected `<style>` tags no longer apply.
- The final answer of an OpenCode, Codex or Claude Code chat keeps its quote, copy, regenerate and fork buttons.
- Fixes: a running background helper no longer shows as queued, `bash -c -- …` is checked like `bash -c …`, `/export` creates folders and never overwrites, MCP resources are cut at whole characters, and the terminal app no longer reloads the chat while an answer streams.
- Models quick setup offers Claude Opus 5.6 and Claude Sonnet 5.6.
- The README download link is a badge, and releases publish the Debian package automatically.
- The chat composer formats headings, lists, quotes, rules, code blocks and inline Markdown as you type or paste, with a toggle back to raw Markdown.
- Workbench browser tabs stay scoped to their project, return when you switch back, and idle tabs (the primary included) can be closed individually.
- The subagent transcript dialog is centered with adaptive height, a blurred backdrop, model logos, task cards and a copy button per reply.
- Fixes: error alerts dismiss automatically while pausing on hover, focus or background windows; code blocks chain vertical wheel scrolling immediately at their edges; the composer model picker stays clear of Steer and Stop; and Settings buttons under Usage & Limits no longer touch.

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
- Long runs keep your whole task when Penguin compacts older messages. Compaction accounts for context size. With default settings, chats over 80 messages may also compact at about 100,000 estimated tokens, even on models with larger windows.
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
