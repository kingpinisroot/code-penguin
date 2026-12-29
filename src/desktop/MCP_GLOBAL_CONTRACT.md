# Global MCP servers contract

MCP servers configured in the desktop app are user-level integrations. They
belong to the user profile, not to the workspace that was open when they were
added. Access remains a per-project decision.

Implementation: `src/desktop/mcp-preferences.ts` (migration, scope resolution,
grants), `src/electron/keyring.ts` (storage), `src/runtime/capabilities.ts` (per-project
opt-in), `src/desktop/extensions-api.ts` and `src/desktop/server.ts`. Tests: `test/desktop/mcp-preferences.test.mjs`
and `test/desktop/mcp-global.test.mjs`.

## Sources and precedence

| Scope | Where it is stored | Visible in | Active in a project |
| --- | --- | --- | --- |
| `global` | Desktop preference file (Electron userData) `mcpServers`. Credentials are `safeStorage`-encrypted in the same file: `authToken`, and OAuth in `mcpServerOAuth[name]`. | Every workspace | Only when the project enabled it (opt-in) |
| `project` | Legacy desktop entries kept bound to one workspace: `mcp[workspace][name]`, credentials in `mcpOAuth[workspace][name]` | That workspace only; overrides a global entry of the same name | By default, as before |
| `config` | `penguin.json`, from `~/.penguin` or the trusted project config | As configured | By default, as before. Unchanged. |

Name clashes between desktop entries and `penguin.json` are still refused when
saving (409 "already used by a harness MCP server").

## Trust and permissions

- A global server is **opt-in per project**. Its capability entry has `scope: "global"` and `projectOptIn: true`, and it resolves to `state: "disabled", reason: "opt-in"` until the project enables it with `PATCH /api/capabilities { runtime, id: "mcp:<name>", enabled: true }`. This applies to Penguin and each ACP runtime. Adding or migrating a global server never grants access to other projects.
- Adding a server with `PUT /api/preferences { kind: "mcp", … }` while a project is open enables it for that project only. An explicit "off" choice in that project is kept.
- Sandbox rules (`allowExternalMcp`, network), permission rules, approvals and the ACP sharing rules (HTTPS, and `shareWithRuntimes` or the legacy `shareWithAntigravity`) apply unchanged. Grants for a new server enable it for Penguin, Antigravity, OpenCode and Muse Code choices (`MCP_GRANT_RUNTIMES`).
- Global stdio servers have no fixed working directory. They start in the workspace of the run that uses them, inside that run's sandbox. A migrated server keeps a custom `cwd` it already had.

## Tool call limit

`timeoutMs` (integer, 1000 to 3600000) is the time one tool call of this server may take; the default is 300000 (`src/mcp/limits.ts`). It is part of the definition, so `PUT /api/preferences { kind: "mcp", … }` accepts it in every scope: a missing field keeps the saved limit, `""` clears it, anything else is 400. `penguin.json` uses the same field and bounds. `GET /api/bootstrap` returns it in `mcp[]` for desktop servers.

- Each progress report of the server restarts the limit. One hour after the start a call ends in any case.
- A call that runs out of time gets `notifications/cancelled`. The server keeps running with its other calls. Before its next call it must answer a `ping` within 30 seconds, otherwise it is started again.
- Handshake, discovery and health checks always get 30 seconds. Neither of the latter two ends a server that is busy with a call.
- External runtimes that connect to a shared HTTPS server themselves use their own limits.

## Local servers in external runtimes

Penguin sends Antigravity, OpenCode and Muse Code HTTP MCP servers only. Muse skips ACP-supplied servers in folders it does not trust. A desktop stdio server the user shares with one of these runtimes (`shareWithRuntimes`, which accepts stdio servers with a non-empty `command`; HTTP servers still need HTTPS) reaches it through a loopback proxy (`src/desktop/stdio-mcp-proxy.ts`):

- **Gates.** All must hold: the runtime uses `mcp: "shared-https"`; the server is explicitly shared with that runtime; its capability is active for the project and it is not disabled; its name is not the reserved delegation name; it comes from the desktop's own servers, never from repository `penguin.json`; and the run's sandbox, built from the run's policy (`read-only`, `workspace-write`, `full-access` → off), allows external MCP. Otherwise it is not offered, and a sandbox refusal is logged on the run stream. At most 16 servers per run.
- **Slots.** Each server gets one slot per run (and per delegate of a run): `http://127.0.0.1:<port>/api/mcp/proxy/<32 hex>` with its own 32-byte bearer token. A token opens only its own slot. Slots are revoked when the run or delegate ends; the token then returns 401.
- **Process.** The server starts on the first `tools/list` or `tools/call`, once, with the sandbox's sanitized environment plus the server's own `env` and unlocked `authEnv` credential. A crashed connection is restarted on the next request; a call is never replayed. A runtime that closes its request cancels that call.
- **HTTP.** POST JSON-RPC 2.0 only, no `Origin`, `application/json`, at most 1 MiB, no batches, at most 16 calls in flight per slot. Methods: `initialize`, `ping`, `tools/list` (no `_meta` hints), `tools/call`; others return `-32601`.
- **Secrets.** The proxy token, the unlocked credential and the run's other MCP secrets are redacted from tool results and errors, and from the run's events and transcripts.

## Credentials

- Secrets are only stored encrypted in the desktop preference file. They are never copied into project files, `penguin.json`, logs or API responses. Project config still rejects plaintext `authToken`.
- A damaged preference file never stops the app or loses a credential silently: its readable entries are kept, the original moves to `preferences.json.damaged-<time>-<id>` beside it, and the app names that path once and says whether some keys or sign-ins must be entered again (`src/electron/preferences-file.ts`).
- OAuth tokens belong to the server definition and the user profile. A global server has one credential that every workspace reads. A token is used only while its `resource` matches the server's URL, so editing the URL invalidates it.
- A legacy project-scoped server keeps its credential bound to its own workspace. It is never used for another workspace's server of the same name.
- The OAuth routes are unchanged (`/api/mcp/oauth/start`, `/status`, `DELETE /api/mcp/oauth`). The server resolves the right scope.

## Migration (automatic, once)

On first start, Electron moves `mcp[workspace]` entries to `mcpServers`:

1. Servers are processed in sorted workspace and name order. A new name becomes global. An identical definition from another workspace merges into it (comparison ignores `disabled`, `cwd` and the encrypted token).
2. The `cwd` the desktop filled in automatically (the workspace path) is dropped.
3. Encrypted `authToken` and OAuth blobs move unchanged and are never decrypted. A duplicate's stale copy is dropped.
4. A same-named server with a **different** definition stays project-scoped in its workspace, so tool names (`mcp__<name>__…`) and permission rules keep working there.
5. Every workspace that had a migrated server enabled receives a capability grant for it, so nothing that worked before stops working. Workspaces that had it disabled, or never had it, must opt in.
6. `mcpMigration: { version: 1 }` marks the store. Grants are written before the store is saved, so an interrupted migration simply runs again; it is idempotent.

## API changes (additive)

`GET /api/bootstrap` `mcp[]` entries gain:

| Field | Meaning |
| --- | --- |
| `scope` | `"global"`, `"project"` (legacy, this workspace only) or `"config"` (`penguin.json`) |
| `enabledInProject` | Active for the open project in the Penguin runtime |
| `projectOptIn` | Present (`true`) when the server waits for this project's opt-in |

Capability entries for MCP (`GET /api/capabilities`) gain `scope` and, for
global servers, `projectOptIn`. Preference stores without `mcpScopes` (older
builds, tests) keep the previous behaviour: every desktop entry is treated as
`project`.
