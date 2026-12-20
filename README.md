# Code Penguin

**A Linux desktop workspace for coding agents, with a native CLI and multiple runtimes.**

Code Penguin combines an agent chat, project workbench, provider configuration, and extension management in one Electron application. Use the built-in Penguin runtime or connect the official Codex, Antigravity, OpenCode, and Claude Code CLIs.

<p align="center">
  <img src="https://img.shields.io/badge/Platform-Linux_amd64-FCC624?style=for-the-badge&logo=linux&logoColor=black" alt="Linux amd64" />
  <img src="https://img.shields.io/badge/Desktop-Electron-5796D8?style=for-the-badge&logo=electron&logoColor=white" alt="Electron desktop" />
  <img src="https://img.shields.io/badge/Version-0.5.5-blue?style=for-the-badge" alt="Version 0.5.5" />
  <a href="https://github.com/kingpinisroot/code-penguin/releases/latest">Download latest release</a>
  <img src="https://img.shields.io/github/license/kingpinisroot/code-penguin?style=for-the-badge" alt="MIT license" />
</p>

> **Status:** Early access. The desktop package and CLI are evolving; review the security model before enabling project-provided tools or granting an external runtime broader access.

## What’s included

- **Agent chat:** streaming responses, tool activity, approvals, reasoning and usage events, attachments, slash commands, response variants, and conversation branches.
- **Five runtimes:** the native Penguin agent loop, Codex through its App Server, Antigravity and OpenCode through ACP, and Claude Code through its CLI. Runtime switches preserve the chat and create explicit handoff segments.
- **Providers and models:** configurable API connections, model IDs and display names, model discovery, reasoning-effort choices, defaults, and ordered fallbacks.
- **Project workbench:** workspace file browsing and previews, Git status and diffs, history and blame, live refresh, and change artifacts. The workbench is read-only; it does not stage, commit, reset, or edit workspace files.
- **Embedded browser:** a separate, isolated browser view that can also be driven by the native agent through its browser tools.
- **Context and capabilities:** project memory, skills, plugins, MCP servers, and lifecycle hooks, with capability availability resolved for the selected runtime.
- **Persistent sessions:** JSONL transcripts, resumable runtime segments, checkpoints, and project-specific context.

## New in 0.5.5

- Ask Penguin about earlier decisions in the same project. The `conversationSearch` tool returns short excerpts with their chat titles and IDs. As with other tool results, excerpts can be sent to the active model.
- Choose Boreal Moss or Coral Dawn in the theme gallery, or mix the Grove and Clay palettes with Lime and Coral accents.
- Open the context indicator by the composer or go to Settings → Models & Providers → Usage & Limits to view chat token usage or subscription limits. The Limits view shows reported usage and reset times when available. API rate limits remain separate.
- Bash commands, JSON and common status lines now use theme colors in tool details. The elapsed timer for a long tool chain updates without scanning every call.
- Long runs keep your whole task when Penguin compacts older messages. Compaction now follows the context size instead of a fixed count of 80 messages.
- The catalog adds Skill Creator, Math Olympiad, Remotion and HyperFrames. Seven more model families have icons.

## New in 0.5.4

- Long runs with many tool calls stay responsive: new output no longer restyles the whole window.
- Scrolling no longer shows repeated, misplaced or missing parts of the window on Wayland with NVIDIA.
- The default model and the run defaults share one card, and Quick setup offers suggested models beside your providers instead of in the Catalog.

## New in 0.5.3

- Review hooks by source and choose whether a new hook runs in this project or all projects.
- Choose optional GitHub permissions, compare MCP runtime availability and navigate chats from the left margin in narrower windows.
- Run sandboxed shells and hooks in projects that contain Electron `.asar` archives, and see model, tool and sandbox time per run.

## New in 0.5.2

- Use the entire Settings row and press Escape twice in the composer to stop a run.
- Code actions now sit together on the right. Chat trims trailing blank lines and shows whole seconds after the first second.

## New in 0.5.1

- **Voice input.** Dictate in the composer with the microphone or `Ctrl+Shift+D`. Speech is recognized on your computer with a model you download once, and the text lands in the draft. See [Voice input](docs/VOICE_INPUT.md).
- **Subagents.** Each working subagent shows what it is doing and since when, and can be stopped without ending the run.
- **Chat minimap.** One dash per question at the left edge of the chat; point at it for a preview, select it to jump there.
- **Models.** Remove a model from its card menu in Settings → Models.

## New in 0.5.0

- **Long conversations.** The desktop reuses unchanged turns and remembers where you were reading when you switch chats. Repeated code snippets have independent wrap, collapse and height settings.
- **Subagent scheduling.** In Settings → Agent, choose 1–4 simultaneous delegates per run. The default is four. On a smaller machine, start with one or two. Up to 16 additional requests wait in order.
- **Plugins.** In Plugins → Catalog, filter by OpenAI / Codex or Claude Code. You can also install from a folder or repository. Review the requested permissions and any skipped components before enabling a plugin.
- **Storage.** Older messages in large chats move to adjacent history files. Back up the entire sessions directory before upgrading. Older versions only see the newest part of a segmented chat. Export a full conversation in 0.5.0 before downgrading.
- **MCP transports.** Legacy SSE servers are refused with a message. Use stdio or a Streamable HTTP endpoint.
- **Custom gateways.** If you used a vendor key implicitly with a third-party endpoint, set `model.apiKeyEnv` explicitly to the variable intended for that endpoint.

## Install

Build the Ubuntu/Debian amd64 desktop package from a checkout and install it:

```sh
npm ci
npm run package:deb
sudo apt install ./dist/packages/code-penguin-desktop_0.5.5_amd64.deb
```

The package bundles Electron and the Penguin harness. The terminal interface is available as `code-penguin-tui`; it requires Node.js 20+ and Bun 1.4.5+ on `PATH`.

For Codex, Antigravity, OpenCode, or Claude Code, install the corresponding official CLI separately and authenticate it with its vendor login command. Code Penguin discovers these executables from `PATH` or `~/.local/bin`.

See [Installation](docs/INSTALL.md) for the standalone CLI installer, release tarballs, custom prefixes, and uninstall instructions.

## First run

1. Open a project with the workspace picker.
2. Go to **Settings → Models** and add a provider: name, API base URL, key if required, and model IDs.
3. Choose the default provider and model, then select the runtime in the composer.
4. Review permission requests before allowing tools or external runtime access.

Desktop provider credentials are stored encrypted with Electron's system credential storage. CLI credentials are supplied through environment variables. Provider profiles and desktop defaults are stored separately from the shared chat sessions.

## Development

Requirements for the Linux desktop package build:

- Linux amd64 with `dpkg-deb`
- Node.js and npm (the package declares Node.js 20+)
- Project dependencies installed with npm

```sh
npm ci
npm run typecheck
npm test
npm run package:deb
```

The Debian package is written to `dist/packages/`. The desktop development entry point is:

```sh
npm run build
npm run desktop
```

The CLI can also be run from the checkout:

```sh
export DEEPSEEK_API_KEY="your-key"
penguin run "Explain the failing test and propose a fix"
penguin plan "Review the migration plan"
penguin doctor
```

Useful scripts are defined in [package.json](package.json). Tests use Node's test runner through `tsx`; `npm test` builds the bundle before running the suite.

## Security model

Code Penguin applies permission policy and sandboxing at the harness/runtime boundary:

- Built-in file tools validate workspace paths and reject traversal and symlink escapes. Writes use atomic replacement; patch operations validate and roll back on mismatches.
- Shell commands, MCP calls, hooks, and agent tools pass through permission and approval handling. A best-effort dangerous-command denylist is a heuristic, not an operating-system security boundary.
- On Linux, Bubblewrap provides the protected shell modes. Host execution and broader access are separate choices.
- Project settings are untrusted by default. Hooks, MCP servers, provider routing, and policy settings from a project require explicit project trust.
- External runtimes retain their own tool rules. Code Penguin maps its permission presets to each adapter. OpenCode and Claude Code use permission checks without an OS sandbox. **Full Access** requires explicit confirmation.
- The embedded browser runs in a separate Electron session with a restricted bridge and network policy.

Read [Linux sandbox and agent runtime](docs/SANDBOX.md), [Desktop runtimes](docs/RUNTIMES.md), and [Architecture](docs/ARCHITECTURE.md) before changing trust or permission settings.

## Documentation

- [Architecture](docs/ARCHITECTURE.md)
- [Desktop runtimes and handoffs](docs/RUNTIMES.md)
- [Linux sandbox and agent runtime](docs/SANDBOX.md)
- [Installation](docs/INSTALL.md)
- [Voice input](docs/VOICE_INPUT.md)
- [Design notes](docs/DESIGN.md)

## License

MIT. See [LICENSE](LICENSE).
