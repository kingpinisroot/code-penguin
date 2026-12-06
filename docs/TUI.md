# Code Penguin TUI

The optional penguin tui command starts a Bun/OpenTUI React application. It runs the existing Node.js CLI runtime in a private child process and exchanges versioned NDJSON messages over stdin/stdout pipes. The protocol is local to the parent/child pair; it does not open a port or start an HTTP server. The child owns provider clients, tools, permissions, sessions, hooks, MCP connections and subagents. The Bun process renders events and sends user actions.

The backend accepts explicit workspace, environment and Penguin home values through main(). Backend stdout is reserved for NDJSON, and agent output streams into UI callbacks. The parent closes the pipe on exit, which aborts active runs and denies pending approvals. Desktop and TUI share a per-session lease under $PENGUIN_HOME/runs/. The TUI cancels by backend-issued run ID even after switching sessions. A repeated operation ID returns its recorded state, and an interrupted run is reported rather than replayed.

Sessions remain in the existing $PENGUIN_HOME/sessions JSONL store. Cross-process file locks serialize transcript edits, appends, deletes and project registry updates. The first Desktop startup imports existing preferences into the shared $PENGUIN_HOME/projects.json registry, including when a TUI has already initialized it. Desktop project edits update this registry, and the TUI reads and activates projects from it. Legacy sessions without an explicit project ID are matched by workspace.

## Linux installation

The Ubuntu amd64 Debian package includes the TUI and its OpenTUI dependencies.
Build it with `npm run package:deb`, then install the `.deb` from `dist/packages/`.
Run `code-penguin-tui` with Node.js 20 or newer and Bun 1.4.5 or newer on `PATH`.

The separate add-on archive targets Linux x86_64 with glibc (the project’s Ubuntu target). Build it on a matching host with Bun 1.4.5 or newer:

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

- Ctrl+P: project switcher; arrow keys then Enter activate the project.
- Ctrl+N: start a new session.
- Ctrl+J / Ctrl+K: move through the session list.
- Enter: send the composer text; Ctrl+C: exit.
- During a tool approval, Y approves and N denies; Escape aborts the active run.
- Slash commands: /new, /project, /model NAME, /rename TITLE, /delete, /abort.

The chat uses OpenTUI’s Markdown renderable for Markdown and Tree-sitter highlighting for fenced code. Resizing is handled by OpenTUI’s renderer and React resize hook.
