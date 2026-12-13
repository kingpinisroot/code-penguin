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
  <img src="https://img.shields.io/badge/Version-0.3.8-blue?style=for-the-badge" alt="Version 0.3.8" />
  <img src="https://img.shields.io/github/license/kingpinisroot/code-penguin?style=for-the-badge" alt="MIT license" />
  <a href="https://github.com/kingpinisroot/code-penguin/stargazers"><img src="https://img.shields.io/github/stars/kingpinisroot/code-penguin?style=for-the-badge&logo=github" alt="GitHub stars" /></a>
  <img src="https://img.shields.io/badge/Status-Early_Access-orange?style=for-the-badge" alt="Early access" />
</p>

---

Code Penguin is a coding agent for Linux x86_64. It runs your chosen model in a
tool loop that can read, search and edit a project and run commands, while a
permission engine decides what needs your approval and Bubblewrap isolates
shell commands. It comes in three interfaces that share sessions and settings:

- **CLI** (`penguin`, alias `code-penguin`): interactive sessions, one-shot runs,
  read-only planning and a JSON mode for scripts and CI.
- **Desktop app**: chats, approvals, a workbench with files, Git, diffs, a
  preview browser and AI review, provider management, MCP servers and skills.
- **Terminal UI** (`penguin tui`): a full-screen interface for the same runtime.

The CLI is a single bundled ESM file with no production npm dependencies.

> **Status: early access (0.3.8).** Read the [security model](#security-model)
> before running it on a repository you do not trust.

## Contents

- [Install](#install)
- [Quick start](#quick-start)
- [Features](#features)
- [Security model](#security-model)
- [Configuration](#configuration)
- [CLI reference](#cli-reference)
- [Documentation](#documentation)
- [Development](#development)

## Install

Requirements:

- Linux x86_64 (developed and tested on Ubuntu 26.04)
- Node.js 20 or newer, with npm
- The distribution `bubblewrap` package for protected shell execution
- No root privileges for the CLI

### CLI from a checkout

```sh
git clone https://github.com/kingpinisroot/code-penguin.git
cd code-penguin
./install.sh
penguin --version
penguin doctor
```

The installer builds and packs the checkout and installs it into `~/.local`
with an isolated npm cache. It never uses `sudo` or changes your global npm
configuration. Choose another location with `PENGUIN_PREFIX=/path ./install.sh`.
If it prints a PATH hint, add `~/.local/bin` to your shell profile.

### Desktop package

The Ubuntu amd64 package bundles Electron, the CLI and the terminal UI. Build
it from a checkout with Node.js 22.12+ and Bun 1.4.5+, then install it:

```sh
npm ci
npm run package:deb
sudo apt install ./dist/packages/code-penguin-desktop_0.3.8_amd64.deb
```

Open **Code Penguin** from Applications. To use the terminal UI from the
package, run `code-penguin-tui` with Node.js 20+ and Bun 1.4.5+ on `PATH`.

[docs/INSTALL.md](docs/INSTALL.md) covers release tarballs, offline installs,
the npm route, custom prefixes and uninstalling.

## Quick start

### Command line

Credentials come from environment variables and are never written to the
JSON configuration:

```sh
export DEEPSEEK_API_KEY="your-key"

cd ~/src/my-project
penguin run "Find why the login test fails and fix it"
penguin plan "Propose a migration to the new API"     # read-only, never edits
penguin run                                             # interactive session
penguin run --json "Run the test suite and summarize"  # one JSON result for scripts
```

The default provider is DeepSeek (`deepseek-chat`). Use
`--provider openai-compatible --base-url ... --model ...` for any compatible
endpoint, or see [Providers](#providers).

When a tool needs approval, the CLI asks on a TTY. Without a TTY, unanswered
approvals are denied. `--yes` approves ask-gated tools, but the
dangerous-command denylist still applies and plan mode stays read-only.

### Desktop

1. Open a project with the workspace picker in the sidebar.
2. In **Settings → Providers & Models**, choose **Add provider** and enter a
   name, the API base URL, an API key if required, and one or more model IDs.
   Saved keys are encrypted with the system keyring.
3. Pick a default provider and model, then start a chat.

Chats show tool calls and approval requests as they happen. The permission
selector offers Read Only, Workspace Write, Full Access (no approvals and no
sandbox, confirmed in a dialog) and Custom (your saved defaults). The desktop shares saved chats with
the CLI and can also drive Codex and Antigravity; see
[Desktop runtimes](docs/RUNTIMES.md).

## Features

**Agent loop and tools**

- One loop for OpenAI-compatible endpoints and the Anthropic Messages API, with
  retries on transient errors, timeouts and redacted error messages.
- Tools: `bash`, `readFile`, `writeFile`, `editFile`, `applyPatch` (Codex-style
  patches with rollback), `glob`, `grep` and `listFiles`, plus memory, rules,
  skills and source tools.
- Subagents: the model can delegate to a read-only `explore` helper or a scoped
  `general` helper with fresh context and one level of depth.
- An optional ranked repository map (`--repo-map`) for orientation in large
  projects.

**Safety**

- A permission engine with allow, ask and deny rules and the modes `default`,
  `plan`, `accept-edits` and `bypass`.
- Bubblewrap isolation for shell commands, hooks and local MCP servers in the
  `read-only` and `workspace-write` sandbox modes.
- Workspace confinement and deny paths for the built-in file tools.
- Project configuration is untrusted unless you pass `--trust-project`.

**Sessions and project knowledge**

- JSONL sessions with resume, continue, export, branches and response variants.
- Checkpoints that snapshot the workspace before changes and rewind by exact ID.
- `PENGUIN.md` and `AGENTS.md` instructions at user and project level, path-scoped
  project rules, and curated notes in `.penguin/memory/*.md`.

**Extensions**

- MCP servers over stdio and HTTP(S), exposed as `mcp__<server>__<tool>`.
- Lifecycle hooks for session start, pre/post tool, compaction and stop.
- Local plugins with permission grants, command aliases and sandboxed hooks;
  Claude Code Markdown plugins can contribute skills, commands and helpers.
- `SKILL.md` skills from `~/.agents/skills`, `${CODEX_HOME:-~/.codex}/skills`,
  `/etc/codex/skills` and, for trusted projects, `.agents/skills` and
  `.codex/skills`. Invoke one in desktop chat with `/skill-id`.

**Desktop**

- Multiple concurrent chats, a side chat about a running conversation, and
  conversation artifacts.
- A workbench with Quick Open, file previews, Git status and history, diffs,
  changeset review, blame and an AI review of the current changes.
- An integrated browser for web pages and static workspace previews.
- Provider profiles with model lists and effort levels, appearance settings,
  and a live sandbox diagnostic.

## Security model

Code Penguin separates policy from isolation.

- **Policy.** The permission engine checks every tool call. Read-only
  inspection commands such as `ls`, `git status`, `git diff` and `rg` run
  without a prompt. Mutations, redirects, substitutions and other complex shell
  syntax ask first. Explicit deny rules always win, and a best-effort denylist
  blocks common destructive commands (such as recursive deletion of protected
  paths or disk formatting) even with `--yes`. Plan mode offers only read-only
  tools.
- **Permission rules.** The first matching rule wins. A Bash pattern is a
  regular expression matched against a whole command segment, so
  `git status(?: --short)?` covers `git status` and `git status --short`.
  Segments joined by `;`, `&&`, `||` or pipes are checked one by one: every
  segment must be allowed for automatic approval, and any deny blocks the call.
- **Shell isolation.** In `workspace-write` and `read-only` modes, shell
  commands, hooks and local MCP servers run under Bubblewrap with separate
  namespaces, a seccomp filter, a minimal environment and the project mounted
  at `/workspace`. If Bubblewrap cannot start, the command fails instead of
  falling back to the host. CLI shell networking is blocked by default; the
  desktop uses host networking for ordinary runs. Mode `off` runs commands on
  the host and must be chosen explicitly. Run `penguin doctor` in a project to
  test the real configuration.
- **File tools.** Built-in file tools check paths against the workspace,
  attached sources and deny paths, including symlink targets. Writes stay
  inside the workspace in protected modes.
- **Untrusted content.** File contents, tool output, web pages and MCP results
  are treated as data, not instructions. Project instructions, rules and skills
  guide the agent but cannot grant permissions.
- **Project configuration.** Hooks, MCP servers, provider routing, permission
  policy and sandbox settings in `.penguin/settings.json` apply only with
  `--trust-project`. A trusted project can tighten the sandbox; host execution
  and wider network access remain your choice.
- **Hooks.** A `post_tool` hook can replace a result or withhold it from the
  model, but the tool has already run by then.
- **Credentials.** API keys stay in environment variables or, on the desktop,
  in encrypted storage. Avoid putting secrets in command arguments or project
  configuration. Memory and instruction files influence the agent, so keep
  them under review.

The kernel is shared with the host. For code you do not trust at all, use a VM
or container. Details: [sandbox guide](docs/SANDBOX.md) and
[security notes](docs/SECURITY_FOLLOWUP.md).

## Configuration

Settings are layered; later entries override earlier ones:

1. built-in defaults
2. `$PENGUIN_HOME/penguin.json` (default `~/.penguin/penguin.json`)
3. `<workspace>/.penguin/settings.json` (presentation fields only unless `--trust-project`)
4. a named entry under `profiles`, selected with `--profile`
5. `PENGUIN_<SECTION>__<KEY>` environment variables
6. CLI flags

```sh
penguin config path
penguin config show
penguin config set permissions.mode plan
penguin config set sandbox.mode read-only
```

`penguin init` creates a minimal `.penguin/settings.json` and `PENGUIN.md`.
Provider credentials are never written to settings: set the environment
variable named by `model.apiKeyEnv` (default `PENGUIN_API_KEY`; DeepSeek also
reads `DEEPSEEK_API_KEY`). Explicit MCP `env` and `headers` values are plain
configuration, not a secret store.

Example `~/.penguin/penguin.json`:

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

### Providers

| Provider | Default endpoint | Credential |
| --- | --- | --- |
| `deepseek` | `https://api.deepseek.com/v1` | `DEEPSEEK_API_KEY` or `PENGUIN_API_KEY` |
| `openai-compatible` | configured `baseUrl` | `model.apiKeyEnv` / `PENGUIN_API_KEY` |
| `anthropic` | `https://api.anthropic.com` | `ANTHROPIC_API_KEY` |
| `ollama` | `http://127.0.0.1:11434/v1` | none |

A custom `baseUrl` must use HTTPS. Loopback hosts such as `127.0.0.1` may use
HTTP. URLs with embedded credentials are rejected.

### MCP servers

```sh
penguin mcp list
penguin mcp tools
penguin mcp call mcp__filesystem__read_file '{"path":"README.md"}'
penguin mcp test
```

MCP tools go through the same approval path as built-in tools. Enable
`sandbox.allowExternalMcp` to connect them in workspace-write mode; plan and
read-only modes exclude them. For HTTP authentication, set `authType` to
`bearer`, `api-key` or `header` (with `authHeaderName`) and name the variable
that holds the credential in `authTokenEnv`; `authEnv` passes a credential to
one stdio server. Remote HTTP servers must use HTTPS. Plain HTTP is accepted
for loopback hosts, or for a remote host only when that server sets
`"allowCleartextHttp": true`; credentials always require HTTPS.

### Hooks

Hooks receive `{ "event": "...", "data": ... }` on stdin. A non-zero exit, a
timeout, a broken guard response or `{"allowed":false}` blocks the action, so
a failing guard fails closed. A hook may return `{"data": ...}` to transform
the event payload. Hooks use the active shell isolation and network policy.

### Sessions, checkpoints and memory

Sessions are JSONL files under `$PENGUIN_HOME/sessions/`; checkpoints are under
`$PENGUIN_HOME/checkpoints/` with owner-only permissions. Snapshots skip
protected paths such as `.env` and honor `sandbox.denyPaths`. Rewinding a
complete checkpoint may remove files created after it; incomplete ones only
restore captured files. Avoid concurrent edits while capturing or rewinding.

Project notes are ordinary Markdown files in `.penguin/memory/`, so they can be
reviewed and committed. `PENGUIN.md` and `AGENTS.md` are loaded from
`$PENGUIN_HOME` and the workspace, capped at 128 KiB per file.

## CLI reference

```text
penguin run [prompt]         Run a session; no prompt starts an interactive session
penguin plan [prompt]        Read-only planning mode
penguin resume <session>     Continue a saved session
penguin init                 Create .penguin/settings.json and PENGUIN.md
penguin doctor               Check platform, config, tools and credentials
penguin session <cmd>        list | show | export | delete | resume
penguin config <cmd>         show | get <key> | set <key> <value> | path
penguin mcp <cmd>            list | tools | call | test
penguin checkpoint <cmd>     list | create | rewind
penguin tui                  Full-screen terminal interface (requires Bun)
penguin version
```

Common `run` flags (see `penguin --help` for all):

| Flag | Meaning |
| --- | --- |
| `-C, --cwd <dir>` | Workspace directory |
| `--provider <name>` | `deepseek`, `openai`, `openai-compatible`, `anthropic`, `ollama` |
| `--model <name>` / `--base-url <url>` | Model and endpoint |
| `--permission-mode <mode>` | `default`, `plan`, `accept-edits`, `bypass` |
| `--sandbox <mode>` | `off`, `read-only`, `workspace-write` |
| `--max-turns <n>` | Cap on model requests per run (default 50) |
| `--allowed-tools <list>` | Comma-separated tool allowlist |
| `--session <id>` / `--continue` | Resume a saved session |
| `--no-session` | Do not persist this run |
| `--checkpoint` | Capture a checkpoint before the run |
| `--trust-project` | Apply the project's hooks, MCP, policy and provider settings |
| `--json` | Print one JSON result object |
| `-y, --yes, --yolo` | Approve ask-gated tools |
| `--no-tty` | Disable interactive UI and prompts |

Exit codes: `0` completed, `1` configuration or runtime failure or turn limit,
`130` interrupted with Ctrl-C.

In `--json` mode, progress goes to stderr and stdout carries one object:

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

A persisted run also returns a `sessionId` for `penguin resume`. Errors are
printed as `{"type":"error","error":"..."}` on stderr.

## Documentation

Using Code Penguin:

- [Install and uninstall](docs/INSTALL.md)
- [Sandbox and agent runtime](docs/SANDBOX.md)
- [Desktop runtimes: Codex and Antigravity](docs/RUNTIMES.md)
- [Terminal UI](docs/TUI.md)
- [Security notes and residual risks](docs/SECURITY_FOLLOWUP.md)

Contributing:

- [Architecture](docs/ARCHITECTURE.md)
- [Design rationale](docs/DESIGN.md)
- [Feature research matrix](docs/research/feature-matrix.md)
- [AI review contract](docs/REVIEW_CONTRACT.md)
- Desktop API contracts in [`src/desktop/`](src/desktop/) (`*_CONTRACT.md`)

## Development

Node.js 20 or newer is required.

```sh
npm ci               # install locked development dependencies
npm run build        # bundle into dist/
npm run typecheck
npm test             # build, then run the full test suite
npm run desktop      # launch the desktop app from the checkout
./scripts/build-release.sh   # release tarball in dist/release/
```

Tests use `node:test` and live under `test/`. See [AGENTS.md](AGENTS.md) for
code style, test and commit conventions.

## Uninstall

```sh
./uninstall.sh
# or: PENGUIN_PREFIX=/custom/prefix ./uninstall.sh
```

The uninstaller removes only the launcher and the package directory under the
chosen prefix. Sessions, checkpoints and `$PENGUIN_HOME` are kept. Remove the
desktop package with `sudo apt remove code-penguin-desktop`.

## License

MIT. See [LICENSE](LICENSE).
