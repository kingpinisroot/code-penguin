# Code Penguin TUI

The optional penguin tui command starts a Bun/OpenTUI React application. It runs the existing Node.js CLI runtime in a private child process and exchanges versioned NDJSON messages over stdin/stdout pipes. The protocol is local to the parent/child pair; it does not open a port or start an HTTP server. The child owns provider clients, tools, permissions, sessions, hooks, MCP connections and subagents. The Bun process renders events and sends user actions.

The backend accepts explicit workspace, environment and Penguin home values through main(). Backend stdout is reserved for NDJSON, and agent output streams into UI callbacks. The parent closes the pipe on exit, which aborts active runs and denies pending approvals. Desktop, TUI and the terminal commands share a per-session lease under $PENGUIN_HOME/runs/: `penguin run`, `plan` and `resume` hold their session until they end, an interactive prompt until you leave it, and `penguin session delete` holds it while deleting. A session in use elsewhere is refused with a message. The TUI cancels by backend-issued run ID even after switching sessions. A repeated operation ID returns its recorded state, and an interrupted run is reported rather than replayed.

Sessions remain in the existing $PENGUIN_HOME/sessions JSONL store. Cross-process file locks serialize transcript edits, appends, deletes and project registry updates. The first Desktop startup imports existing preferences into the shared $PENGUIN_HOME/projects.json registry, including when a TUI has already initialized it. Desktop project edits update this registry, and the TUI reads and activates projects from it. Legacy sessions without an explicit project ID are matched by workspace.

## Linux installation

The Ubuntu amd64 Debian package includes the TUI and its OpenTUI dependencies.
npm and `install.sh` install neither `code-penguin-tui` nor the files `penguin tui` needs.
Build it with `npm run package:deb`, then install the `.deb` from `dist/packages/`.
Run `code-penguin-tui` with Node.js 20 or newer and Bun 1.4.5 or newer on `PATH`.

To use `penguin tui` with a CLI from npm or `install.sh`, build the separate add-on archive from a source checkout. Releases on GitHub do not include it. It targets Linux x86_64 with glibc (the project’s Ubuntu target). Build it on a matching host with Bun 1.4.5 or newer:

~~~sh
npm run build
npm run package:linux-tui
~~~

Release packaging requires the committed Bun lockfile and installs its pinned React/OpenTUI production dependencies with a frozen lock, including the matching @opentui/core-linux-x64 native renderer package. The archive includes the TUI source, Bun lockfile, installer, JavaScript dependencies and native renderer so installation and terminal startup can work offline.

Install the base Code Penguin CLI separately, install Bun 1.4.5 or newer, then install the add-on from the local archive:

~~~sh
archive="$PWD/dist/code-penguin-tui-linux-x64.tar.gz"
tmp_dir="$(mktemp -d)"
tar -xzf "$archive" -C "$tmp_dir"
bash "$tmp_dir/install-tui.sh" "$archive"
rm -rf "$tmp_dir"
penguin tui
~~~

Runtime requirements are Node.js 20 or newer for the existing agent backend, Bun 1.4.5 or newer for OpenTUI, and a glibc Linux x86_64 terminal. The TUI archive does not bundle Bun, Node.js, provider credentials or the base Code Penguin CLI. No package registry access is needed after the archive has been built and installed; model-provider requests still need the configured provider to be reachable (or a local provider such as Ollama).

Alpine/musl needs a separately built archive with OpenTUI’s musl native package and its system C++ runtime libraries. The glibc archive is not supported on musl systems.

## Keyboard and controls

- Type `/` in the composer to discover commands for the current view. Filter by typing, use ↑/↓ to select, Enter to execute, and Escape to dismiss.
- Ctrl+P: action palette. Ctrl+O or `/project`: project switcher.
- Ctrl+N: start a new session.
- Ctrl+J / Ctrl+K: move through the session list.
- Enter: send the composer text. Shift+Enter inserts a newline. Ctrl+C or `/exit` quits.
- During a tool approval, Y approves and N denies; Escape aborts the active run.

| Commands | What they do |
| --- | --- |
| `/models`, `/provider`, `/connect` | Browse or select provider/model pairs. Use `/model MODEL` or `/models PROVIDER MODEL` to select directly. Connect with a base URL, then discover models or enter a model ID manually. |
| `/agents`, `/agent NAME` | Choose the main agent or delegate subsequent prompts to an available helper. Use `/agent default` to switch back. |
| `/new`, `/sessions`, `/rename`, `/delete` | Create, select, rename, and delete sessions. |
| `/undo`, `/redo`, `/compact` | Hide or restore conversation turns. Undo also returns the prompt to the composer. Workspace files stay as they are. `/compact` enables earlier context compaction while preserving the transcript. |
| `/mcp`, `/permissions`, `/status`, `/usage`, `/abort` | Inspect runtime state, test an MCP connection with `/mcp test NAME`, edit the approval mode, show token usage, or stop a run. |
| `/help`, `/settings`, `/export`, `/editor`, `/exit` | View shortcuts and config paths, export Markdown, edit a draft using `VISUAL` or `EDITOR`, or exit. |

An environment-backed connection uses the existing Code Penguin config and stores only the variable name. Set it before launching the TUI. A pasted key stays in the backend process and is cleared on exit. Electron-only credentials stored in its keyring are available from Desktop. Use a configured environment variable or enter a temporary key when connecting from the TUI. Manual model entry supports endpoints without discovery, and the next run checks that the endpoint accepts the model.

The chat uses OpenTUI’s Markdown renderable for Markdown and Tree-sitter highlighting for fenced code. Resizing is handled by OpenTUI’s renderer and React resize hook.

## Resuming a desktop chat

The terminal UI and CLI respect a saved Read Only or Workspace Write sandbox
when resuming a chat. A stricter terminal sandbox still applies. Full Access
and Custom leave terminal settings unchanged, including permission rules. One
line says when a chat narrowed the run, and `/status` shows it too.

The CLI reuses a saved model on the configured provider unless you select a
model explicitly. For a different provider or a desktop connection, resume in
the app or select a terminal provider with `--provider`.
