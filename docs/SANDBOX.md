# Linux sandbox and agent runtime

Code Penguin routes Bash, shell hooks, plugin hooks and stdio MCP through one sandbox contract. In protected modes Bubblewrap is the Linux provider. Install the distribution package at `/usr/bin/bwrap`. Run `penguin doctor --cwd /path/to/project` or **Settings → Security → Runtime diagnostics → Test shell isolation**. Both execute a probe with the real workspace mounts and filter. Missing prerequisites, namespace errors, denied working directories, mount failures, or filter failures block the command. Code Penguin does not switch to host execution after a failure. Host mode is a separate explicit choice and reports partial enforcement.

Bubblewrap manages the mount and namespace lifecycle without a privileged
application helper. Raw `unshare` would leave mount setup and teardown in the
harness. A seccomp filter by itself can constrain syscalls but cannot define the
visible project tree. Service managers and container runtimes add host-side
deployment requirements for a per-command desktop tool.

## Isolation and policy

| Mode | Shell workspace | CLI network by default |
| --- | --- | --- |
| `workspace-write` | Read and write under `/workspace` | Separate network namespace |
| `read-only` | Read-only under `/workspace` | Separate network namespace |
| `off` | Host process under the account's permissions | Host network |

Bash starts in `/workspace` or a validated subdirectory of it. Paths passed to built-in tools still resolve against the selected host project. Plan mode removes mutating tools and runs configured hooks with a read-only workspace and a private network namespace. Permission rules, the destructive-command denylist, and required approvals still apply before a model tool runs, including with an isolated shell. A shell timeout or stop terminates the launcher, and its PID namespace ties the descendant lifetime to the launcher. Built-in data tools run inside the application with workspace or explicitly attached source path checks, deny rules, and symlink rejection. Protected modes also reject nonregular and multiply linked files through those tools.

- **Kernel controls.** Bubblewrap creates user, mount, PID, IPC, UTS, and cgroup namespaces. The launcher drops capabilities, sets `no_new_privs`, disables new user namespaces inside the sandbox, creates a new session, and mounts a new `/proc` and minimal `/dev`. The amd64 seccomp filter denies Unix and other non-IP socket creation, keyring syscalls, ptrace, perf, BPF, userfaultfd, io_uring, and namespace entry. Ordinary process and thread creation still works. The filter rejects other syscall ABIs. [Ubuntu Bubblewrap manual](https://manpages.ubuntu.com/manpages/noble/man1/bwrap.1.html)
- **Mounts and secrets.** Available system runtimes under `/usr` and distro library directories are read-only. The account home, user-installed runtimes in `/usr/local`, and host temp and service directories are absent unless the owner lists a directory in `sandbox.readPaths`; each read root is mounted read-only (never writable) and absolute deny paths below it are masked. Built-in read tools (readFile, listFiles, glob, grep) may read absolute paths outside the workspace, still applying deny rules, symlink resolution and regular-file checks; write tools remain confined to the workspace in protected modes. A fresh home and temp directory are available inside each shell. The launcher rejects account-home roots, system paths, and projects with nested mounts. It masks existing denied entries, special files, and hard links to files outside the allowed tree. Denied entries include `.env`, `.env.*` except `.env.example`, common authentication files and directories (including the sign-ins of Codex, Claude Code, Gemini and Antigravity, and OpenCode), app state inside the project, and the configured `sandbox.denyPaths`. The isolated shell environment starts from a fixed minimal set. `sandbox.envAllowlist` applies to host-mode environment scrubbing.
- **Runtime grants.** Owner settings may list exact executable paths in `sandbox.runtimeExecutables`. Each grant exposes that executable read-only, adds only its parent directory to the sandbox `PATH`, and for scripts includes the nearest package tree and declared runtime dependencies. Symlinks and shebang interpreters are resolved before launch. The setting is not applied from project settings. No host home or `~/.local` tree is mounted. A configured stdio MCP server gets the same narrowly scoped visibility for its executable and package closure after external MCP is approved. A missing executable, interpreter or declared dependency returns a runtime diagnostic and does not fall back to host execution.
- **Network.** `sandbox.network=blocked` gives the subprocess private loopback and no host or internet connectivity. `host` explicitly exposes the host network, including local TCP services, and makes minimal DNS and certificate paths available. Provider requests are made by the application outside the shell sandbox. Authorized inputs can leave the machine through the configured provider.
- **Trusted extensions.** In `workspace-write`, configured MCP servers require `sandbox.allowExternalMcp=true`. Read-only and plan runs exclude them. Local stdio servers inherit the same workspace, process, and shell network controls as Bash. Per-server environment credentials reach Bubblewrap through a pipe and are provided only to the server process environment. Other host environment variables do not enter the protected process. HTTP MCP connections originate in the desktop or CLI application, so the shell network setting does not restrict those connections. Their enforcement report identifies application-owned networking as partial; enabling a remote server grants it an application connection. Its own host policy determines the resources it can access. Cancelling a run disconnects MCP clients and stops local server processes. An HTTP server may finish an operation it already received.
- **Diagnostics.** Tools such as `uname`, `git`, and the visible `/proc` can inspect the environment. The distro's `/usr/lib/os-release` provides `/etc/os-release` when available. The sandbox uses its own hostname and only exposes the approved system mounts. Native desktop launches with no selected folder use a dedicated scratch directory.
- **Host requirements.** The Debian package recommends Bubblewrap 0.8 or newer. Ubuntu 24.04 and 26.04 provide versions above that packaging baseline. Ubuntu 22.04 ships an older package. The live probe determines whether the installed executable and host policy support this configuration. [Ubuntu package versions](https://packages.ubuntu.com/bubblewrap) Ubuntu may restrict creation of capability-bearing user namespaces through AppArmor. Install the distro package and have the system administrator review the policy if the probe fails. Code Penguin does not request privileges or change system security policy. [Ubuntu 24.04 release notes](https://documentation.ubuntu.com/release-notes/24.04/) · [Ubuntu AppArmor documentation](https://documentation.ubuntu.com/security/security-features/privilege-restriction/apparmor/)

The shell sees a shared live workspace. The launcher checks the current type of each entry and tolerates ordinary files disappearing between enumeration and inspection. It opens directories without following symlinks and rejects a replaced workspace root. Existing masked paths are determined at launch. Host processes that create credentials, mounts or aliases during setup or execution can change what is visible. Use a dedicated checkout with trusted concurrent writers. Install dependencies inside the approved tree with a distribution runtime. Global stores, cache directories, and hard links to files outside the workspace stay outside the supported dependency layout. The kernel and system runtime are shared with the host. Disk, CPU, memory and process quotas are outside this isolation model. Data already in allowed files can be read using an approved tool. Explicit attached sources are available to the application's read-only source tools and are not mounted into Bash. Hooks use the selected shell policy and run as lifecycle extensions once configured or granted.

Workspaces with many external hard links may take longer to launch. Code
Penguin uses an empty read-only mount for subtrees that contain only those
protected links when the number of per-file mounts would be large. Package
managers with external stores can use copy-based imports to keep dependency
files available inside the workspace. The launcher still checks the workspace
inspection budget and fails closed if the kernel refuses a mount.

Desktop uses host networking for normal shell runs and enables configured MCP
integrations in workspace-write mode. Plan runs retain their read-only and
private network policy. Denied paths and runtime executable grants are still
read from owner configuration. For CLI runs, owner settings control network
access and MCP opt-in, and trusted project settings may tighten network access.
Trusted project settings can also request read-only mode or add denied paths.

Run cancellation skips unstarted lifecycle hooks and terminates the running hook
group. Bubblewrap's PID namespace also contains its descendants. In explicit
host mode, a descendant that starts a separate process group is outside that
group's kill scope. Cancelling during a post-tool hook suppresses the tool
result and leaves any effects the tool already performed.

## Agent runtime settings

The [versioned core prompt](../src/runtime/prompt.ts) is maintained in source and shown read-only in Settings. Settings assemble four separate runtime layers.

1. **Core** contains identity, coding behavior, verification and protected boundaries.
2. **User** contains autonomy, planning, clarification, communication, user instruction files and editable instructions. Standard uses behavior settings and user instruction files. Customize also includes the custom text. Advanced adds the workflow text.
3. **Project** contains repository context, selected sources, memory guidance and optional project `AGENTS.md` and `PENGUIN.md`. These are read from the git root down to the workspace and from each folder the run touches below it; a folder without either file contributes `CLAUDE.md`, else `GEMINI.md`. All project instruction files of one prompt share a 256 KiB budget. A project with a folder can save its context under `projectContext` in `.penguin/settings.json`.
4. **Task** contains the permission mode, shell policy, available tools, continuation state, helper role and skill context. The current request is sent as the user message.

The desktop app sends the saved **Agent** behavior preferences with each turn to the selected runtime, including Claude, Codex and ACP agents. Autonomy includes both the numeric value and guidance for its range (0–33 conservative, 34–66 balanced, 67–100 autonomous). These preferences guide the model and cannot grant permissions. Custom and workflow text from **Prompt & Instructions** stays out of the external preference block.

User settings persist in `$PENGUIN_HOME/penguin.json` under `agent` and `sandbox`. Omitted settings use defaults, including autonomy 50 and adaptive communication. Autonomy and planning controls influence model behavior. Approval and OS enforcement stay outside the prompt. Desktop and CLI use the same assembly path. Local API clients can read `GET /api/runtime/settings` and patch one of `agent`, `projectContext`, or `sandbox` at a time. The optional `projectId` selects a project and `probe=true` requests a real isolation check. Set shell isolation in the user configuration under `sandbox.mode`. Existing desktop isolation overrides still apply after upgrading and are shown in **Runtime diagnostics**. The composer permission preset is the desktop source of truth: it is saved per chat and as the default for new chats, and each run resolves to one approval mode plus one shell mode. Read Only, Workspace Write and Full Access bypass approval prompts and rely on their shell scope (read-only, workspace-write, or none); explicit deny rules and the destructive-command denylist still apply. `permissions.mode` remains the CLI/configuration fallback for `custom`. Diagnostics resolve the same preset using the same builder as execution.
