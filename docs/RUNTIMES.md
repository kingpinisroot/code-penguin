# Desktop runtimes

Choose a runtime in the composer’s model picker before starting a chat. Existing conversations retain their runtime; choosing another runtime in a saved chat asks to start a new chat, and the old conversation stays saved. Penguin stores a local transcript and the identifier used to reopen the external thread. The vendor CLI owns its own history and authentication.

| Runtime | Connection | Permissions |
| --- | --- | --- |
| Code Penguin | Existing native agent loop and configured model providers | Penguin’s approval policy and sandbox |
| Codex | Local `codex app-server` over standard input and output | Read Only, Workspace Write or Full Access, mapped to the Codex sandbox. Penguin checks the returned sandbox before sending a prompt. Command escalations are accepted only in Full Access. Workspace file-change approvals require a validated target. |
| Antigravity | Local `agy acp --sandbox` over standard input and output | Penguin applies the selected preset to the agent’s permission requests: Read Only permits read-like tools, Workspace Write limits tools to the workspace, Full Access removes the terminal sandbox and allows every request. The vendor’s own rules still apply. |

Install the official CLI for the external runtime you want to use. Sign in with `codex login` or `agy acp --login`. Penguin does not read OAuth token files, pass native provider secrets to these CLIs, or prompt for a vendor API key. Both runtimes must be discoverable through your system path or `~/.local/bin`.

- [Codex App Server documentation](https://learn.chatgpt.com/docs/app-server)
- [Antigravity ACP documentation](https://antigravity.google/docs/cli/acp/)

## Session and execution boundaries

Penguin locks the local session while a runtime is active. Starting a follow-up resumes the existing vendor thread and sends only the new turn. It never automatically retries an external turn after connection loss because the runtime may have executed tools before it disconnected. Partial received text and available reasoning are saved. The Stop button sends the vendor cancellation request and closes a connection that fails to acknowledge it.

The workspace folder is required for external chats. A project with custom sandbox read or deny paths stays on Penguin. Read Only for Antigravity is a Penguin-enforced permission policy, not an OS read-only sandbox. Full Access removes the vendor sandbox and is confirmed in the composer before selection; it runs with your account’s full privileges. The vendors’ runtime-specific tools and data-access rules continue to apply. External chat edits, forks, and regeneration must be performed in the original runtime. Native Penguin conversations retain those desktop operations.

Codex publishes its models and configurable efforts through `model/list`. Automatic effort follows the advertised model default. The first Antigravity turn uses the runtime’s selected settings. Later turns can change the model and reasoning through the options advertised by that ACP session. After a model switch, the runtime supplies the new model’s supported reasoning choices. The context gauge displays reported context usage when the runtime publishes both counts and labels native local estimates accordingly.

## Capabilities and MCP

The Desktop capability inventory indexes skill, plugin, MCP, and hook metadata from their existing configuration owners. Inventory queries omit skill instructions, shell hook commands, and credentials. Availability reflects the stored configuration and compatibility checks. Use **Check connection** for a fresh connection to a single enabled MCP server, or **Check connections** to check all of them. The results list tools and, when advertised by the server, resource names. Resource discovery does not open or download the resources.

Catalog entries are curated from vendor and maintainer documentation. Saving a catalog entry leaves it disabled until the user enables it. GitHub can use a personal access token. Filesystem, pgEdge PostgreSQL, Playwright and Chrome DevTools require an installed server. The desktop MCP UI supports OAuth for HTTP servers when the authorization server offers dynamic client registration (PKCE, state validation, encrypted access/refresh tokens, automatic refresh). Without dynamic registration a client ID must be configured, or the user can paste a bearer token. Slack requires a registered Slack app. Google Drive requires an AI-agent OAuth client. Vendors’ native MCP configuration remains available in the corresponding CLI.

An enabled HTTPS MCP server configured in the desktop app can be explicitly shared with Antigravity. Penguin decrypts its credential immediately before opening the ACP session and sends it only through the local protocol transport. Codex MCP routing and external skill, hook, and plugin activation remain owned by the vendor CLIs.

## Further integration work

The current runtime adapters share transport, session mapping, cancellation, and desktop event formats. Native Penguin retains its existing execution path. A common capability activation contract requires per-runtime support for mounting skills, hooks, and plugins. The next MCP milestone needs real integration tests against each provider’s documented callback and elicitation behavior; OAuth token storage and refresh are implemented locally.
