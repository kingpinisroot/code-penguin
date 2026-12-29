# Security policy

## Supported versions

| Version | Supported |
| --- | --- |
| `0.6.x` | Yes |
| `< 0.6.0` | No |

Fixes go into the latest `0.6.x` release. Please check that a problem still occurs there before reporting it.

## Report a vulnerability

**Do not open a public issue, discussion or pull request for a security vulnerability.**

Use GitHub's private form: **[Report a vulnerability](https://github.com/kingpinisroot/code-penguin/security/advisories/new)**

Please include:

- the Code Penguin version, how you installed it, and your Linux distribution
- the runtime (Penguin, Codex, Claude Code, OpenCode, Antigravity or Muse Code), permission preset, and sandbox mode and network setting
- steps or a small proof of concept, and what an attacker gains
- the output of `penguin doctor` if the sandbox is involved

Remove real API keys, tokens and private project data first.

### What to expect

One person maintains Code Penguin in their spare time. Reports are handled on a best-effort basis, with no guaranteed response or fix time and no bug bounty. Please keep the details private until a fix is released or we have agreed on a disclosure date. You will be credited in the advisory if you wish.

## Security boundaries

A way around one of these protections is **in scope**:

- **Shell sandbox.** In `workspace-write` and `read-only` mode, Penguin's shell commands and hooks run in Bubblewrap on Linux amd64. So do local stdio MCP servers in `workspace-write`; `read-only` runs exclude MCP servers. Each process gets separate namespaces, no capabilities, a seccomp filter, a minimal environment and masked credential files. If the sandbox cannot start, the command fails; it does not fall back to the host.
- **File tools.** Path checks, deny rules and symlink checks apply. In the protected modes, write tools stay inside the workspace and cannot change Git metadata or the folder Git takes hooks from. Read tools may read absolute paths outside it, subject to the deny rules.
- **Git hooks.** Unless a run has Full Access, the hooks of a project run in the sandbox when Penguin's agent commits. They run outside it only after the user approved that commit or push on a card that names them. The user's own Git actions and hooks from the user's global hooks folder are not restricted.
- **Permissions.** Deny rules and required approvals must hold for every tool call Penguin handles. External runtimes keep their own tool rules; the mapping of Penguin's permission presets to them is in scope. Complex shell syntax must not slip past an approval as if it were a simple allowed command.
- **Muse Code permissions.** Like Claude Code and Antigravity, Muse keeps its own permission rules. `muse acp` enforces D-006 (“select-never-create”) and refuses `-c permissions.*`, `--permission-profile` and `--approval-judge`. In `promptUnmatched`, Muse applies the user’s rules first and asks Penguin only about unmatched tools. In Read Only, Muse’s host process enforces `--disable-write --disable-shell --sandbox-network restricted`. Muse allow rules cannot bypass these restrictions.
- **Project trust.** An untrusted repository must not enable its own hooks, MCP servers, provider routing, or permission and sandbox settings in Penguin. This also holds for the project files Claude Code, Codex and OpenCode read themselves, in every permission preset including Full Access. Antigravity decides for itself what it loads. Penguin omits `--trust-workspace` and withholds its orchestrator server for untrusted Muse Code turns, but Muse still honors folders trusted in `$XDG_CONFIG_HOME/muse/trust.json` (or `~/.config/muse/trust.json` when `XDG_CONFIG_HOME` is unset). Penguin cannot override those entries. Muse normally skips project settings and ACP-supplied MCP servers in folders it does not trust. Penguin requires project trust and review before listing Muse or Antigravity models. In the desktop app, trust covers the settings, hooks, skills and MCP servers the project had when you approved them. When they change, no agent starts there before you have reviewed the change. [Desktop runtimes](docs/RUNTIMES.md#when-a-trusted-project-changes) lists the files and the limits of this check.
- **Desktop window.** The renderer runs with `sandbox: true`, `contextIsolation: true` and `nodeIntegration: false`. It cannot navigate away, and web permissions are refused except for the microphone on the app's own page. IPC handlers check that a message comes from the app's main frame, and validate its input. Context menu requests, for example, are reduced to a short list of plain labels and known edit actions.
- **Embedded browser.** Pages run in a separate session without access to the app's preload bridge. Downloads and web permissions are refused, and a network policy filters requests.
- **Local server.** It listens on `127.0.0.1` only and checks the `Host` header. API requests need a random token created at each start, and every method except `GET` also needs the app's own origin. OAuth pages use a random `state` value, and the local MCP endpoints use their own bearer tokens.
- **Credentials.** The desktop app encrypts saved provider keys, MCP tokens and OAuth tokens with the system keyring. The MCP client redacts configured secrets and recognizable tokens from server results and errors. MCP servers that use authentication need HTTPS unless they run on this computer.

## Out of scope

These are known limits or deliberate choices:

- Anything a command does within the access you gave it, including commands you approved.
- Running without isolation: sandbox mode `off`, **Full Access**, or `--yes`/`--yolo` where it approves a call that would otherwise ask.
- Damage from a project you explicitly trusted, or from a plugin, hook or MCP server you installed or enabled.
- Bypasses of the dangerous-command denylist alone. It is a heuristic, not a security boundary. Reports that improve it are welcome as normal issues.
- Network access from the shell when `sandbox.network` is `host`, which the desktop app uses for normal runs. This includes services on your own machine.
- Prompt injection that only changes what the model says or proposes. It is in scope if it gets past a boundary above.
- Secrets that redaction does not recognize, such as encoded or transformed values. Redaction is an extra layer, not a guarantee.
- Attacks that need a malicious process already running under your user account, or root access.
- CPU, memory, disk and process exhaustion by a sandboxed command. The sandbox sets no quotas.
- Bugs in the external CLIs, model providers, Electron or Bubblewrap themselves. Report those upstream. How Code Penguin integrates them is in scope.

If you are unsure, report privately.

See [Linux sandbox and agent runtime](docs/SANDBOX.md) and [Desktop runtimes](docs/RUNTIMES.md) for the full model, and [Security follow-up](docs/SECURITY_FOLLOWUP.md) for known residual risks.
