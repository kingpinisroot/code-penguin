<h1 align="center">Code Penguin</h1>

<p align="center">
  <strong>A careful coding agent for your terminal and desktop.</strong>
  <br />
  <sub>Bring your own model, keep project knowledge in Markdown, and review tool actions before they run.</sub>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Platform-Linux-FCC624?style=for-the-badge&logo=linux&logoColor=black" alt="Linux" />
  <img src="https://img.shields.io/badge/Interfaces-CLI_&_Desktop-5796D8?style=for-the-badge&logo=electron&logoColor=white" alt="CLI and desktop" />
  <img src="https://img.shields.io/badge/Runtime-Node.js_&_Electron-47848F?style=for-the-badge&logo=nodedotjs&logoColor=white" alt="Node.js and Electron" />
  <img src="https://img.shields.io/badge/Version-0.3.6-blue?style=for-the-badge" alt="Version 0.3.6" />
  <img src="https://img.shields.io/github/license/kingpinisroot/code-penguin?style=for-the-badge" alt="MIT license" />
  <a href="https://github.com/kingpinisroot/code-penguin/stargazers"><img src="https://img.shields.io/github/stars/kingpinisroot/code-penguin?style=for-the-badge&logo=github" alt="GitHub stars" /></a>
  <img src="https://img.shields.io/badge/Status-Early_Access-orange?style=for-the-badge" alt="Early access" />
</p>

---

Code Penguin (`penguin`) is an installable AI coding-agent harness for Linux
Ubuntu x86_64. It brings the useful parts of modern agent CLIs into one small,
auditable tool: a real model/tool loop, a permission policy and workspace path checks, persistent
sessions, checkpoints, project memory, MCP tools, subagents, lifecycle hooks, and
a headless JSON mode for CI.

The runtime is a single bundled ESM file with no production npm dependencies.
The installed command is `penguin`; `code-penguin` is an alias.

> Status: early access (`0.3.6`). The permission layer is enforced by the
> harness, not by an operating-system container. Read
> [Security model](#security-model) before running it on an untrusted repository.

## Install

Requirements:

- Linux x86_64 (developed and tested on Ubuntu 26.04)
- Node.js 20 or newer, with npm
- No root privileges

From a checkout:

```sh
cd penguin-agent-harness
./install.sh
```

This builds the bundle, packs it, and installs it into `~/.local` with an
isolated npm cache. It never uses `sudo` or changes global npm configuration.
Use a different prefix with `PENGUIN_PREFIX=/path ./install.sh`. If the installer
prints a PATH hint, add the directory (usually `~/.local/bin`) to your shell.

Verify:

```sh
penguin --version
penguin doctor
```

For release tarballs, offline installs, the npm route, custom prefixes, and
uninstallation, see [docs/INSTALL.md](docs/INSTALL.md).

## Quick start

### Desktop

Install the Ubuntu amd64 package and open **Code Penguin** from Applications:

```sh
sudo apt install ./code-penguin-desktop_0.3.6_amd64.deb
```

The package bundles Electron, the harness, and the terminal UI. Run `code-penguin-tui`
with Node.js 20+ and Bun 1.4.5+ on `PATH`. Desktop runs with its bundled Electron runtime.
From a checkout, use Node.js 22.12+ and Bun 1.4.5+. Run `npm ci`, then build with
`npm run package:deb`. The result is under `dist/packages/`.

Use the sidebar workspace picker to open a project. In **Settings → Providers & Models**,
choose **Add provider** and enter a name, an API base URL, an API key if required,
and one or more model IDs. Each provider has its own endpoint, key and model
list. Code Penguin encrypts saved keys using the system keyring. Choose a
default provider, model, and optional fallback order on the
same page. Existing CLI connections remain available in chat.

The desktop shares the CLI's saved chats. It stores provider profiles and
desktop defaults separately. Chat shows tool calls and approvals as they
happen. Agents lists delegated tasks and their results. MCP Servers loads
configured connectors and lets you add workspace-specific servers.
See [Desktop runtimes](docs/RUNTIMES.md) for Codex and Antigravity setup,
session behavior, permission boundaries, and MCP compatibility.

### Command line

```sh
# Code Penguin reads credentials from the environment; it never stores them
# in the JSON configuration.
export DEEPSEEK_API_KEY="your-key"

cd ~/src/my-project
penguin run "Find why the login test fails and fix it"
penguin plan "Propose a migration to the new API"     # never edits files
penguin run                                             # interactive session
penguin run "Add validation; show me the plan first"   # approval prompts
penguin run --json "Run the test suite and summarize"  # CI / scripts
```

The default provider is DeepSeek (`deepseek-chat`, `https://api.deepseek.com/v1`).
Use `--provider openai-compatible --base-url ... --model ...` for a compatible endpoint.
The `anthropic` and `ollama` aliases remain available in the CLI.
See [Providers](#providers) and `penguin config show`.

When a tool needs approval, the CLI asks on a TTY. In non-interactive mode an
unanswered approval is denied. `--yes` approves ask-gated tools, but the
best-effort dangerous-command denylist still applies and plan mode stays
read-only. Protected shell modes require Bubblewrap. The denylist remains a separate heuristic check.

## What it does

- **One model/tool loop** for OpenAI-compatible endpoints and the Anthropic Messages API.
- **Agent tools:** `bash`, `readFile`, `writeFile`, `editFile`, `applyPatch`
  (Codex-style patch with rollback), `glob`, `grep`, and `listFiles`.
- **Workspace confinement:** file tools resolve paths against the workspace and
  reject paths that leave it or contain symlink components. `read-only` blocks
  mutating file tools and mounts the project read-only for Bash.
- **Approval policy:** common destructive shell commands are best-effort denied
  even under `--yes`. Allow, ask, and deny rules, plan mode, accept-edits, and bypass
  modes are supported.
- **Sessions:** JSONL transcripts, resume/continue, list/show/export/delete.
- **Conversation branches:** fork with a compact hand-off or edit a user message
  in a new branch. Regeneration saves selectable response variants in the same chat.
- **Checkpoints:** snapshot the workspace before changes and rewind a checkpoint
  by its exact id.
- **Memory:** project `PENGUIN.md` and `AGENTS.md`, with user-level fallback in
  `~/.penguin/`; curated project notes live in `.penguin/memory/*.md` and are
  managed by the `memorySearch`, `memoryRead`, and `memoryWrite` tools.
- **MCP:** stdio and HTTP/HTTPS servers, namespaced tools, startup diagnostics,
  environment-based CLI credentials, and encrypted desktop credentials.
- **Desktop provider models:** Refresh model list reads advertised model names
  and effort levels. Model settings can set a display name or declare effort
  levels when the API supports them and its catalog omits them. Choose effort
  above the chat input. The choice is saved with the conversation, and Auto
  uses the provider’s default.
- **Desktop appearance:** System, Light, and Dark modes with accent presets
  and persistent custom colors editable in HEX or HSB.
- **Subagents:** the model can delegate through a `task` tool to a read-only
  `explore` helper or a scoped `general` helper. Helpers have fresh context,
  isolated prompts, one-level depth, and return structured results.
- **Hooks:** shell hooks for session start, pre/post tool, compact, and stop;
  a failing or timed-out guard hook fails closed.
- **Plugins:** local installation, permission grants, command aliases, and
  sandboxed native hooks. Claude Code Markdown plugins can contribute
  namespaced skills, commands, and helpers.
- **Codex skills:** Discover `SKILL.md` in `~/.agents/skills`,
  `${CODEX_HOME:-~/.codex}/skills` (including Codex's bundled `.system`
  skills), and `/etc/codex/skills`. Trusted projects also discover skills in
  `.agents/skills` and `.codex/skills` up to the repository root. Native skills
  retain precedence. Enabling or disabling a skill applies to every project
  (`~/.penguin/skills/activation.json`); repository skills stay per project.
  Use `/skill-id` in desktop chat to explicitly invoke a skill.
- **Automation:** one JSON result object on stdout in `--json` mode; progress and
  tool output go to stderr.
- **No runtime dependency tree:** the release bundle is one JS file.

## Commands

```text
penguin run [prompt]         Run a session; no prompt enters the REPL
penguin plan [prompt]        Read-only planning mode
penguin resume <session>     Continue a saved session
penguin init                 Create .penguin/settings.json and PENGUIN.md
penguin doctor               Check platform, config, tools, and credentials
penguin session <cmd>        list | show | export | delete | resume
penguin config <cmd>         show | get <key> | set <key> <value> | path
penguin mcp <cmd>            list | tools | call | test
penguin checkpoint <cmd>     list | create | rewind
penguin version
```

Useful `run` flags:

| Flag | Meaning |
| --- | --- |
| `-C, --cwd <dir>` | Workspace directory |
| `--provider <name>` | `deepseek`, `openai`, `openai-compatible`, `anthropic`, `ollama` |
| `--model <name>` | Model name |
| `--base-url <url>` | Provider endpoint |
| `--permission-mode <mode>` | `default`, `plan`, `accept-edits`, `bypass` |
| `--sandbox <mode>` | `off`, `read-only`, `workspace-write` |
| `--max-turns <n>` | Hard cap on model requests per run (default 50) |
| `--allowed-tools <list>` | Comma-separated tool allowlist |
| `--session <id>` / `--continue` | Resume saved state |
| `--no-session` | Do not persist this run |
| `--checkpoint` | Capture a checkpoint before the run |
| `--trust-project` | Trust hooks, MCP, and policy settings in this repository's `.penguin/settings.json` |
| `--json` | Emit one JSON result object |
| `-y, --yes, --yolo` | Approve ask-gated tools |
| `--no-tty` | Disable interactive UI and prompts |
| `-m, --message <text>` | Add prompt text |
| `--file <path>` | Read the prompt from a file |

Exit codes: `0` completed, `1` configuration/runtime failure or turn limit, and
`130` interrupted with Ctrl-C.

### Headless JSON

```sh
penguin run --json --no-session "say hello"
```

returns one object shaped like:

```json
{
  "type": "result",
  "success": true,
  "content": "Hello!",
  "model": "deepseek-chat",
  "turns": 1,
  "usage": { "promptTokens": 0, "completionTokens": 0 },
  "stopReason": "complete"
}
```

Omit `--no-session` to persist the transcript; a successful run then also
returns a `sessionId` you can pass to `penguin resume` or `penguin session show`.

Errors in JSON mode are emitted as `{"type":"error","error":"..."}` on stderr.

## Configuration

Configuration is layered, highest priority last:

1. built-in defaults
2. `$PENGUIN_HOME/penguin.json` (default `~/.penguin/penguin.json`)
3. `<workspace>/.penguin/settings.json` (presentation-only unless `--trust-project`)
4. a named entry under `profiles` selected with `--profile`
5. `PENGUIN_<SECTION>__<KEY>` environment overrides
6. CLI flags

```sh
penguin config path
penguin config show
penguin config set permissions.mode plan
penguin config set sandbox.mode read-only
penguin config get model.provider
```

`penguin init` creates a minimal `.penguin/settings.json` and `PENGUIN.md`.
Settings are plain JSON. Provider credentials are **never** written there: set
the environment variable named by `model.apiKeyEnv` (default `PENGUIN_API_KEY`;
the DeepSeek provider also checks `DEEPSEEK_API_KEY`). Explicit MCP `env` and
`headers` values are configuration, not a secret store; prefer environment
references supported by the server.

Example settings. Put this in `~/.penguin/penguin.json`, or in a project's
`.penguin/settings.json` only when you trust that repository and run with
`--trust-project` (untrusted projects may set presentation fields only):

```json
{
  "version": 1,
  "model": {
    "provider": "openai-compatible",
    "baseUrl": "http://127.0.0.1:11434/v1",
    "name": "qwen2.5-coder",
    "apiKeyEnv": "LOCAL_API_KEY",
    "timeoutMs": 180000
  },
  "permissions": {
    "mode": "default",
    "default": "ask",
    "rules": [
      { "tool": "bash", "pattern": "git status(?: --short)?", "decision": "allow" }
    ]
  },
  "sandbox": {
    "mode": "workspace-write",
    "denyPaths": ["~/.ssh", "~/.gnupg", ".env"],
    "readPaths": ["~/reference-data"]
  },
  "mcpServers": {
    "filesystem": {
      "transport": "stdio",
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "."]
    }
  },
  "hooks": [
    { "event": "pre_tool", "command": "my-audit-hook", "matcher": "bash" }
  ]
}
```

## Providers

| Provider | Default endpoint | Credential |
| --- | --- | --- |
| `deepseek` | `https://api.deepseek.com/v1` | `DEEPSEEK_API_KEY` or `PENGUIN_API_KEY` |
| `openai-compatible` | configured `baseUrl` | `model.apiKeyEnv` / `PENGUIN_API_KEY` |
| `anthropic` | `https://api.anthropic.com` | `ANTHROPIC_API_KEY` |
| `ollama` | `http://127.0.0.1:11434/v1` | none |

A custom `baseUrl` must use HTTPS, except loopback hosts such as `127.0.0.1`,
which may use HTTP; URLs with embedded credentials are rejected.

The provider layer supports tool calls, retry on transient HTTP statuses, request
timeouts, and redacted error messages.

## Security model

Code Penguin has two independent layers:

- **Policy:** the permission engine classifies shell commands. Harmless
  inspection commands (`ls`, `git status`, `rg`, `node --version`, …) run
  without a prompt; mutations, redirects, substitutions and other complex
  syntax ask. A best-effort denylist blocks common destructive commands (for
  example recursive deletion targeting protected absolute paths such as `/`,
  `/etc` and `/mnt/data`, parent traversal, unresolved recursive targets, and
  disk formatting) even when `--yes` is supplied. Read tools may read outside
  the workspace subject to deny rules, while mutations stay confined to it in
  protected modes. Plan mode advertises only read-only tools and rejects
  mutations in the core loop. `--allowed-tools` restricts which agent tools are
  available.
- **Permission rules:** the first matching rule wins, including `ask`. A Bash
  pattern is a regular expression matched against an entire command segment.
  For example, `git status` covers that exact command, and
  `git status(?: --short)?` also covers `git status --short`. Bash segments
  joined by `;`, `&&`, `||`, or pipes are evaluated individually. Every
  segment must allow for automatic approval, and any deny blocks the call.
  Redirects, substitutions, shell expansions, and other complex syntax
  require approval unless already denied. Explicit `ask` rules also apply to
  tools that normally run without a prompt.
- **Shell isolation:** Ubuntu/Linux amd64 uses Bubblewrap in `workspace-write`
  and `read-only` modes. The project is mounted at `/workspace` and launcher
  failures block execution. Desktop uses host networking for ordinary runs.
  CLI shell networking is blocked by default. `off` explicitly
  uses the host. Install the distro `bubblewrap` package and run `penguin doctor`
  from the project directory to check the real configuration.
- **Built-in tools and extensions:** file tools use project or attached-source
  path checks. Shell hooks and local MCP servers follow the shell policy.
  Desktop permits configured MCP integrations in workspace-write mode. CLI
  users can opt in through the harness configuration. Remote MCP and provider
  requests originate in the application process.
- Project configuration is untrusted by default. Hooks, MCP servers, provider
  routing, permission policy, and stricter sandbox settings in
  `.penguin/settings.json` require `--trust-project`. A trusted project can
  restrict the sandbox further. Host execution and broader network access remain
  user choices.
- Hook matchers check raw string values as well as serialized event data.
  A `post_tool` hook can return `data.result` to replace the result or
  `allowed: false` to withhold it from the model and interface. The tool has
  already run by that point, so withholding the result does not undo its effects.
- Memory files can influence model behavior. Keep them under review.
- API credentials stay in environment variables. Avoid putting secrets in
  command arguments or project config. The optional `penguin-desktop` browser
  launcher passes a private temporary HTML file to the browser. The file is
  removed after the first authenticated request or launcher shutdown. With
  `--no-open` or if opening fails, the terminal shows the authenticated URL
  for manual use.

The [sandbox and runtime guide](docs/SANDBOX.md) lists the active kernel controls,
filesystem and network limits, and the layered prompt settings. The desktop
Settings categories expose behavior, the proposed core prompt, project context,
and a live sandbox diagnostic.

## Sessions, checkpoints, and memory

```sh
penguin run "start the refactor"                 # creates a session
penguin session list
penguin session show <id>
penguin session export <id> --output notes.md
penguin resume <id> "continue"
penguin run --continue "continue latest"
```

Sessions are JSONL files under `$PENGUIN_HOME/sessions/`. Checkpoints are stored
under `$PENGUIN_HOME/checkpoints/` with owner-only directory permissions. New
snapshots skip default protected paths such as `.env` at any depth and honor
configured `sandbox.denyPaths`. The manifest records incomplete snapshots,
including those that hit the file count or byte limit. Incomplete, empty, and
older checkpoints without a completeness marker restore captured eligible files
without deleting uncaptured files. A complete, nonempty checkpoint may remove
files created after capture. Capture and rewind operate on a live filesystem.
Avoid concurrent edits during either operation. Rewinding requires the exact
checkpoint ID and `--yes` in non-interactive mode.

User and project `PENGUIN.md` and `AGENTS.md` are layered separately from
`$PENGUIN_HOME` and the selected workspace. Keep them short:
the loader caps memory at 128 KiB per file.

## MCP

```sh
penguin mcp list
penguin mcp tools
penguin mcp call mcp__filesystem__read_file '{"path":"README.md"}'
penguin mcp test
```

MCP tools are exposed as `mcp__<server>__<tool>` and pass through the same
approval path as built-in tools. Configure servers under `mcpServers` in layered
settings. Enable `sandbox.allowExternalMcp` to connect them in workspace-write
mode. Plan and read-only modes exclude them. For HTTP authentication, set `authType` to `bearer`, `api-key`, or
`header` (with `authHeaderName`) and store the credential in `authTokenEnv`.
Remote HTTP servers must use HTTPS; plain HTTP is accepted for loopback hosts,
or for a remote host only when that server sets `"allowCleartextHttp": true`
(credentials still require HTTPS).
CLI credentials use named environment variables; `authEnv` passes a stdio
credential to only that server. The desktop stores credentials encrypted and
supports custom HTTP headers and stdio environment credentials.

Agents can search and update durable project knowledge through the memory tools.
Notes are ordinary Markdown files in `.penguin/memory/`, so they can be reviewed,
edited, and committed like other project files. Agents should preserve useful
decisions and facts, not conversation transcripts.

## Hooks

Hooks receive `{ "event": "...", "data": ... }` on stdin. A non-zero exit, a
timeout, a broken guard response, or `{"allowed":false}` blocks the action. A
hook may return `{"data": ...}` to transform the event payload. Hooks run as
local shell commands using the active shell isolation and network policy.

## Development

```sh
npm install
npm test             # build + full integration test suite
npm run typecheck
./scripts/build-release.sh
```

Documentation:

- [Install and uninstall](docs/INSTALL.md)
- [Architecture](docs/ARCHITECTURE.md)
- [Design and feature rationale](docs/DESIGN.md)
- [Feature research matrix](docs/research/feature-matrix.md)
- [Environment report](docs/research/environment.md)

## Uninstall

```sh
./uninstall.sh
# or: PENGUIN_PREFIX=/custom/prefix ./uninstall.sh
```

The uninstaller removes only the launcher and the `penguin-agent-harness` package
directory under the chosen prefix. It does not delete sessions, checkpoints, or
`$PENGUIN_HOME`; keep or remove that state deliberately.

## License

MIT. See [LICENSE](LICENSE).
