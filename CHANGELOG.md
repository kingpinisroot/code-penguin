# Changelog

Each section lists what changed in that release. Releases go up in steps of 0.0.1.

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
