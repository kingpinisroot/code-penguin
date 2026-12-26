# Code Penguin

**A Linux desktop workspace for coding agents, with a native CLI and multiple runtimes.**

Code Penguin combines an agent chat, project workbench, provider configuration, and extension management in one Electron application. Use the built-in Penguin runtime or connect the official Codex, Antigravity, OpenCode, and Claude Code CLIs.

<p align="center">
  <img src="https://img.shields.io/badge/Platform-Linux_amd64-FCC624?style=for-the-badge&logo=linux&logoColor=black" alt="Linux amd64" />
  <img src="https://img.shields.io/badge/Desktop-Electron-5796D8?style=for-the-badge&logo=electron&logoColor=white" alt="Electron desktop" />
  <img src="https://img.shields.io/badge/Version-0.6.1-blue?style=for-the-badge" alt="Version 0.6.1" />
  <a href="https://github.com/kingpinisroot/code-penguin/releases/latest"><img src="https://img.shields.io/badge/Download-Latest_release-2EA44F?style=for-the-badge&logo=github&logoColor=white" alt="Download latest release" /></a>
  <a href="https://kingpinisroot.github.io/code-penguin/"><img src="https://img.shields.io/badge/Website-code--penguin-0F766E?style=for-the-badge&logo=githubpages&logoColor=white" alt="Code Penguin website" /></a>
  <img src="https://img.shields.io/github/license/kingpinisroot/code-penguin?style=for-the-badge" alt="MIT license" />
</p>

> **Status:** Early access. The desktop package and CLI are evolving; review the security model before enabling project-provided tools or granting an external runtime broader access.

## What’s included

- **Agent chat:** streaming responses, tool activity, approvals, reasoning and usage events, attachments, slash commands, response variants, and conversation branches.
- **Five runtimes:** the native Penguin agent loop, Codex through its App Server, Antigravity and OpenCode through ACP, and Claude Code through its CLI. Runtime switches preserve the chat and create explicit handoff segments.
- **Providers and models:** configurable API connections, model IDs and display names, model discovery, reasoning-effort choices, defaults, and ordered fallbacks.
- **Project workbench:** workspace file browsing and previews, Git status and diffs, history and blame, live refresh, and change artifacts. A Git panel stages, unstages and commits files and pushes or opens pull requests after a preview you confirm. It never resets or discards changes.
- **Editor:** project files open with syntax highlighting. Saving first checks that the file has not changed on disk.
- **Worktrees:** a new chat can work in its own Git worktree, so several chats share a project without touching each other’s files.
- **Terminal** *(Debian package)*: your own shell in the chat’s folder, with tabs, links and search.
- **Embedded browser** *(Debian package)*: a separate, isolated browser view that can also be driven by the native agent through its browser tools.
- **Voice input** *(Debian package)*: dictate a message. Speech is recognized on your computer.
- **Terminal UI** *(Debian package)*: `code-penguin-tui` works with the same sessions and projects in a terminal.
- **Context and capabilities:** project memory, skills, plugins, MCP servers, and lifecycle hooks, with capability availability resolved for the selected runtime.
- **Persistent sessions:** JSONL transcripts, resumable runtime segments, checkpoints, and project-specific context.

Only the Debian package contains the full desktop app. npm and `install.sh` install the `penguin` command and `penguin-desktop`, a preview of the app in your browser with read-only settings. The preview has no Electron window, Terminal, Embedded browser or Voice input, and the Terminal UI is not included.

## What’s new

See the [changelog](CHANGELOG.md) for the changes in each release.

## Install

Build the Ubuntu/Debian amd64 desktop package from a checkout and install it:

```sh
npm ci
npm run package:deb
sudo apt install ./dist/packages/code-penguin-desktop_0.6.1_amd64.deb
```

The build needs Node.js 22.12+ and Bun 1.4.5+ (see [Development](#development)). The package bundles Electron, the Penguin harness and the terminal interface `code-penguin-tui`, which requires Node.js 20+ and Bun 1.4.5+ on `PATH`. npm and `install.sh` do not install `code-penguin-tui`.

For Codex, Antigravity, OpenCode, or Claude Code, install the corresponding official CLI separately and authenticate it with its vendor login command. Code Penguin discovers these executables from `PATH` or `~/.local/bin`.

See [Installation](docs/INSTALL.md) for the standalone CLI installer, what each way of installing contains, updates, custom prefixes, and uninstall instructions.

## First run

1. Open a project with the workspace picker.
2. Go to **Settings → Models & Providers** and add a provider: name, API base URL, key if required, and model IDs.
3. Choose the default provider and model, then select the runtime in the composer.
4. Review permission requests before allowing tools or external runtime access.

Desktop provider credentials are stored encrypted with Electron's system credential storage. CLI credentials are supplied through environment variables. Provider profiles and desktop defaults are stored separately from the shared chat sessions.

## Development

Requirements for the Linux desktop package build:

- Linux amd64 with `dpkg-deb`
- Node.js 22.12 or newer with npm (the CLI itself runs on Node.js 20+)
- Bun 1.4.5 or newer, for the terminal interface
- Project dependencies installed with npm
- `python3`, `make` and `g++` to build the terminal's native module (`node-pty`) during `npm ci`. Newer npm versions run only the install scripts listed under `allowScripts` in `package.json`; run `npm rebuild node-pty` if the terminal reports that it is unavailable.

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
- Project settings are untrusted by default. Hooks, MCP servers, provider routing, and policy settings from a project require explicit project trust. This also holds for the project files Claude Code, Codex and OpenCode read themselves. Antigravity is the exception: its CLI has no switch for this and decides itself what it loads from a project. In the desktop app, a trusted project whose settings changed waits for your review before an agent starts.
- External runtimes retain their own tool rules. Code Penguin maps its permission presets to each adapter. Under Read Only and Workspace Write, Claude Code, OpenCode and Antigravity run shell commands in Penguin’s sandbox instead of their own shell. Codex runs under Penguin’s Codex permission profiles, which hide the rest of the disk too. **Full Access** requires explicit confirmation.
- Secrets you enter for an agent through its private form stay in memory for that chat. Agents get only their names: Penguin’s shell sets a value for one command and removes the exact value from tool output.
- The embedded browser runs in a separate Electron session with a restricted bridge and network policy.

Read [Linux sandbox and agent runtime](docs/SANDBOX.md), [Desktop runtimes](docs/RUNTIMES.md), and [Architecture](docs/ARCHITECTURE.md) before changing trust or permission settings.

## Documentation

- [Architecture](docs/ARCHITECTURE.md)
- [Desktop runtimes and handoffs](docs/RUNTIMES.md)
- [Linux sandbox and agent runtime](docs/SANDBOX.md)
- [Installation](docs/INSTALL.md)
- [Changelog](CHANGELOG.md)
- [Voice input](docs/VOICE_INPUT.md)
- [Terminal UI](docs/TUI.md)
- [Design notes](docs/DESIGN.md)

## License

MIT. See [LICENSE](LICENSE).
