# MCP Architecture Audit

> **Post-audit addendum (same working tree, follow-up implementation):**
> Several findings in this snapshot were remediated after the audit:
> MCP OAuth (MCP-01/SEC-07) with PKCE, metadata discovery, dynamic client
> registration, encrypted token storage and refresh; incremental SSE response
> handling (MCP-02); MCP protocol 2025-06-18 negotiation (MCP-03); cleartext
> credential refusal on non-loopback HTTP (MCP-04/SEC-03); a uniform
> Read Only / Workspace Write / Full Access mapping for all three runtimes with
> an explicit Full Access confirmation (CMP-01/CMP-02/SEC-02); visible retry and
> phase status, and the SSE keepalive idle-timeout fix.
> The architectural findings that remain open are the runtime contract,
> capability activation, vendor trust boundaries and real-vendor testing.


**Scope:** `src/mcp/catalog.ts`, `src/mcp/client.ts`, `src/mcp/index.ts`, `src/config/index.ts`, `src/desktop/server.ts` (MCP sections), `src/desktop/app.js` (MCP UI), `electron.mjs` (MCP credential persistence), `docs/RUNTIMES.md`
**Verdict:** the MCP *client* is a solid dependency-free implementation for local stdio servers and simple JSON HTTP servers. The MCP *platform* is not production-ready: OAuth is absent, SSE responses are mishandled, the protocol is outdated, there is no health/reconnection layer, and none of the six hosted catalog entries has an operational integration test.

---

## 1. The six catalog entries

| Entry (`id`) | Transport | Installation | Auth declared | Auth actually supported by Penguin | Runtime assignment | Operational status |
|---|---|---|---|---|---|---|
| GitHub (`github`) | HTTP | Hosted `https://api.githubcopilot.com/mcp/` | Bearer, PAT | Bearer/API-key/header token store yes; OAuth no | Penguin only | **Metadata only.** No integration test; endpoint/auth claim unverified. |
| Filesystem (`filesystem`) | stdio | npm `@modelcontextprotocol/server-filesystem` | none | none needed; stdio sandbox | Penguin only | **Configurable.** npm command/args are not pre-filled; the dialog leaves them to the user. Runs in Bubblewrap with workspace visibility. |
| PostgreSQL (`postgresql`) | stdio/HTTP | binary `pgedge-postgres-mcp` | server-config | Penguin stores no DB credential; the server owns it | Penguin only | **Metadata only.** Requires the binary plus its own DB configuration. |
| Playwright (`playwright`) | stdio | npm `@playwright/mcp` | none | none needed | Penguin only | **Risky.** Chromium inside Bubblewrap with no display/GPU is untested; browser binaries must be installed. |
| Slack (`slack`) | HTTP | Hosted `https://mcp.slack.com/mcp` | OAuth 2.0 (registered Slack app) | **No OAuth** | Penguin only | **Not connectable through Penguin.** UI hides configuration for OAuth entries. |
| Google Drive (`google-drive`) | HTTP | Hosted `https://drivemcp.googleapis.com/mcp/v1` | OAuth 2.0 (AI-agent OAuth client) | **No OAuth** | Penguin only | **Not connectable through Penguin.** Same gap. |

Brave Search remains in the catalog as the seventh entry and is the only one with any prior operational attention.

## 2. Authentication mechanisms: implemented vs metadata

| Mechanism | Implemented | Where | Notes |
|---|---|---|---|
| API key / bearer token | **Yes** | `HttpMcpClient` (`client.ts:490-497`), `mcpCredentialHeader` (`mcp/index.ts`) | Stored encrypted in Electron `safeStorage`; redacted from output. |
| Custom header | **Yes** | same | Header name validated at save and client construction. |
| Basic authentication | **Yes (0.3.0)** | `mcpCredentialHeader`, `HttpMcpClient`, `electron.mjs:294` | Requires `username:password`; HTTPS enforced except loopback; base64 form added to redaction set. |
| stdio environment credential | **Yes** | `authEnv` path | Passed only to the server process environment. |
| OAuth 2.0 | **No** | — | No authorization endpoint, callback, PKCE, state, token exchange, storage or refresh. |
| Refresh tokens | **No** | — | No token lifecycle at all. |
| Revocation / logout | **No** | — | Clearing the keyring entry is the only removal. |
| OAuth dynamic client registration / discovery | **No** | — | MCP authorization spec expects protected-resource metadata; absent. |

**Credential exposure controls that do exist:** plaintext secrets are rejected in config (`validateSecretNotStored`), Electron encrypts tokens, `redirect:"error"` prevents redirect leakage, errors are redacted, runtime MCP headers are scrubbed from output, and the local HTTP API is token-protected. **Gaps:** non-Basic credentials may be sent over plain HTTP (MCP-04), and an OAuth user has no way to avoid pasting a long-lived token.

## 3. Findings

### MCP-01 · High · OAuth is not implemented
- **Affected component:** MCP authentication, Slack and Google Drive integration.
- **Location:** `src/mcp/catalog.ts:95`, `:105`; `src/desktop/app.js:2220-2222`; `docs/RUNTIMES.md:28`, `:34`.
- **Root cause:** the catalog declares `authentication.type: "oauth"` but no OAuth client exists anywhere in the codebase.
- **Evidence:** grep for oauth/pkce/refresh_token/authorization_endpoint finds only the catalog strings and the UI note. `httpAuthOptions` offers none/bearer/basic/api-key/header.
- **Consequences:** Slack and Google Drive cannot be added from the catalog (the Configure button is suppressed), and no MCP server requiring OAuth can complete an authorization flow. A user can only paste a bearer token if the server accepts one.
- **Resolution:** implement MCP authorization: 401 protected-resource metadata discovery, authorization-server metadata, PKCE authorization code flow with a loopback redirect, encrypted access/refresh token storage keyed by server and resource, refresh on 401, revocation/logout, and scope display. Alternatively delegate OAuth to a runtime that already implements it (Codex exposes `mcpServer/oauth/login`) and document that path.
- **Dependencies:** SEC-07, MCP-08.
- **Regression tests:** mock authorization server; PKCE verifier/state validation; refresh on expiry; token never rendered/logged; revoked token clears; invalid redirect rejected.
- **Confidence:** Confirmed.

### MCP-02 · High · SSE responses are read to completion and the wrong event may be used
- **Affected component:** HTTP MCP transport.
- **Location:** `src/mcp/client.ts:483-540`, `:543-571`.
- **Root cause:** `post()` awaits `readBoundedHttpBody(response)` (which waits for stream end) and, for `text/event-stream`, splits all `data:` lines and returns the last one. It never matches the JSON-RPC `id`, never stops at the matching response, and the whole request is bounded by a 30 s `AbortSignal.timeout`.
- **Evidence:** code above; `Accept: application/json, text/event-stream` explicitly invites SSE responses.
- **Consequences:** with a Streamable HTTP server that keeps the SSE stream open, every request hangs until timeout. With a stream containing notifications plus the response, the last event may be a notification or an unrelated message. Hosted servers (GitHub, Slack, Drive) commonly use SSE. This is the single biggest MCP interoperability risk.
- **Resolution:** parse SSE incrementally, dispatch each event by JSON-RPC id, resolve as soon as the response for the request arrives, handle notifications separately, and cancel the reader after resolution. Keep an idle timeout, not a total timeout.
- **Dependencies:** MCP-03.
- **Regression tests:** SSE response with one message; SSE with notification before response; stream kept open after response; multi-event chunking; malformed event; idle timeout.
- **Confidence:** Confirmed by code; real-server impact Strong indication.

### MCP-03 · Medium · Protocol version is pinned to 2024-11-05
- **Affected component:** MCP transport/protocol.
- **Location:** `src/mcp/client.ts:14`, `:121`.
- **Root cause:** the client always requests `2024-11-05` and does not consult the server's negotiated version beyond storing the result.
- **Evidence:** constant and initialize params.
- **Consequences:** newer servers may reject or downgrade; newer capabilities (resources/templates, structured tool output, elicitation, streamable HTTP semantics) are unavailable.
- **Resolution:** advertise the newest supported version, accept the server's negotiated version, and gate features on it. Add a compatibility matrix.
- **Dependencies:** MCP-02.
- **Regression tests:** old server, current server, unsupported version response.
- **Confidence:** Confirmed.

### MCP-04 · High · Credentials may be sent over cleartext HTTP
- **Affected component:** HTTP MCP transport, credential handling.
- **Location:** `src/mcp/client.ts:443-449` (constructor), `:483-507` (post).
- **Root cause:** HTTPS is enforced only for Basic authentication on non-loopback. Bearer/API-key/custom-header tokens are sent over whatever URL the user configured.
- **Evidence:** the Basic guard is the only protocol check.
- **Consequences:** a token can be sniffed on a shared network or exposed through a misconfigured endpoint. The UI allows `http://` URLs.
- **Resolution:** require HTTPS for any credential-bearing server except loopback, and show a clear error otherwise.
- **Dependencies:** SEC-03.
- **Regression tests:** http + bearer rejected; loopback allowed; https allowed.
- **Confidence:** Confirmed.

### MCP-05 · Medium · No health monitoring, reconnection or server notifications
- **Affected component:** MCP connection lifecycle.
- **Location:** `src/mcp/client.ts:598-660` (`McpManager`), `:198-232` (disconnect).
- **Root cause:** clients are created per run and closed at the end; there is no persistent connection, health check, auto-reconnect, `notifications/tools/list_changed` handling, or server-initiated request handling beyond cancellation.
- **Evidence:** `connectAll`/`closeAll`; no reconnect code; list changes not subscribed.
- **Consequences:** a server restart mid-run breaks tools; tool lists become stale; the UI's "Check connection" is a manual one-shot.
- **Resolution:** a per-session MCP supervisor with reconnect/backoff, tool-list invalidation, health status and structured errors.
- **Dependencies:** MCP-02.
- **Regression tests:** server drops mid-session and reconnects; tool list change; repeated failures stop after a budget.
- **Confidence:** Confirmed.

### MCP-06 · Medium · Resources are discoverable but not usable
- **Affected component:** MCP resources.
- **Location:** `src/mcp/client.ts:155-180`; `src/cli.ts:1055-1070`.
- **Root cause:** `resources/list` is implemented for a connection probe, but there is no `resources/read` tool, no resource templates, no subscriptions, and `McpManager` does not expose resources to the agent.
- **Evidence:** only the probe consumes `listResources`; no `resources/read` in the repo.
- **Consequences:** the UI can show resource names but the agent cannot open them. "Resource discovery does not open or download" is documented, but there is no next step.
- **Resolution:** a `mcp__<server>__read_resource` tool with URI allow-listing, size bounds and redaction; optional templates.
- **Dependencies:** none.
- **Regression tests:** read a resource, reject an unlisted URI, bound the size, redact secrets.
- **Confidence:** Confirmed.

### MCP-07 · Medium · Catalog metadata has UI and operational gaps
- **Affected component:** MCP catalog UI.
- **Location:** `src/mcp/catalog.ts:38-109`; `src/desktop/app.js:2180-2230`, `:2335-2406`.
- **Root cause:** entries are descriptive. npm entries pre-fill neither command nor args (only binary/hosted pre-fill); OAuth entries cannot be configured; there is no "test connection" from the catalog card; `compatibility.runtimeStatus` is always `"unchecked"`.
- **Evidence:** `mcpDialog` uses `install.command`/`install.url` only; the OAuth branch suppresses Configure.
- **Consequences:** every npm server requires the user to know the exact invocation; OAuth servers are dead ends; the UI cannot distinguish "curated" from "working".
- **Resolution:** pre-fill a complete invocation per installation kind, add per-entry setup instructions, a connection test and an auth-status badge.
- **Dependencies:** MCP-01.
- **Regression tests:** configure each entry from the catalog and connect (filesystem/playwright locally; hosted with a mock).
- **Confidence:** Confirmed.

### MCP-08 · Medium · Hosted entries are unverified and may not match real requirements
- **Affected component:** catalog accuracy.
- **Location:** `src/mcp/catalog.ts:49-58`, `:89-108`.
- **Root cause:** endpoints and auth claims were curated from documentation but never exercised. GitHub's `api.githubcopilot.com/mcp/` may require Copilot entitlement or OAuth rather than a PAT; Slack/Drive require OAuth.
- **Evidence:** no tests; only ID assertions in `test/desktop/chat.test.mjs:291-292`.
- **Consequences:** a user may configure an entry that cannot authenticate.
- **Resolution:** verify each entry against its live documentation and a mock/real server; record the last verified version/date.
- **Dependencies:** MCP-01.
- **Regression tests:** contract tests per hosted entry with recorded protocol fixtures.
- **Confidence:** Unverified.

### MCP-09 · Medium · Local servers inside the sandbox are untested for real workloads
- **Affected component:** MCP execution sandbox.
- **Location:** `src/mcp/client.ts` stdio client; `src/sandbox/linux.ts`.
- **Root cause:** MCP stdio processes run under Bubblewrap with workspace mounts. Playwright needs to launch Chromium (sandbox/display/GPU), and filesystem servers need directories. Neither is tested.
- **Consequences:** "configured" does not mean "runnable".
- **Resolution:** per-entry smoke tests and documented required args; for Playwright, document/adjust Chromium flags or run it in a dedicated mode.
- **Dependencies:** none.
- **Regression tests:** Playwright launch in the sandbox; filesystem server with an allowed dir and a denied dir.
- **Confidence:** Unverified.

### MCP-10 · Medium · MCP runtime assignment is asymmetric
- **Affected component:** multi-runtime MCP.
- **Location:** `src/runtime/capabilities.ts:43-44`; `src/desktop/server.ts:1685-1701`.
- **Root cause:** only Antigravity receives shared HTTP MCP; Codex is never given MCP from Penguin; stdio is never shared.
- **Consequences:** a user cannot use one MCP server across all runtimes; they must configure each vendor separately.
- **Resolution:** Codex MCP via thread/start configuration (or vendor config), with explicit user assignment per server/runtime; extend the capability registry.
- **Dependencies:** CAP-08.
- **Regression tests:** assign one HTTP server to Antigravity and Codex; assert each receives it only when assigned.
- **Confidence:** Confirmed.

### MCP-11 · Low · Auth configuration validation is incomplete
- **Affected component:** config validation, runtime sharing.
- **Location:** `src/config/index.ts:430-445`; `src/mcp/index.ts:26-34`.
- **Root cause:** `authHeaderName` is not required when `authType === "header"`; the Basic `username:password` shape is validated only at save time and client construction.
- **Consequences:** a hand-edited config can pass validation and fail later, or produce an undefined header name in the Antigravity sharing path.
- **Resolution:** enforce cross-field rules in `validateConfig`.
- **Dependencies:** none.
- **Regression tests:** header without name rejected; basic without colon rejected.
- **Confidence:** Confirmed.

---

## 4. Slack and Google Drive: exact remaining work

| Prerequisite | Slack | Google Drive | Penguiness |
|---|---|---|---|
| Application credentials | Registered Slack app (client ID/secret) | AI-agent OAuth client (client ID/secret) | **Missing user configuration** |
| OAuth implementation | Authorization URL, scopes, redirect, PKCE, state, token exchange | Same + Google scopes | **Missing code** |
| Token storage | Encrypted access + refresh tokens, keyed by server/resource | Same | **Missing** |
| Refresh / revocation | On 401, on expiry, on logout | Same | **Missing** |
| Server-side integration | Hosted MCP endpoint exists | Hosted MCP endpoint exists | **No Penguin code needed, but no OAuth** |
| Transport correctness | HTTP SSE handling must work | Same | **Missing (MCP-02)** |
| User configuration | Enable server, scopes, workspace | Enable server, scopes, account | **Missing UI** |
| Tests | Mock auth server + recorded MCP fixtures | Same | **Missing** |

A manually obtained bearer token could be pasted for a short-lived workaround, but the catalog UI does not offer Configure for OAuth entries. Nothing here is "complete" merely because the catalog entry exists.

## 5. Connection lifecycle and logging summary

- **Registration/configuration:** via config files and the desktop dialog; catalog entries leave it disabled until enabled.
- **Transport:** stdio and Streamable HTTP (JSON body; SSE handling flawed).
- **Connection lifecycle:** per run or per probe; session ID tracked; closed after use.
- **Tool discovery:** `tools/list` with schema validation and duplicate-name filtering.
- **Resource discovery:** `resources/list` only in a probe, paginated, bounded.
- **Tool execution:** `tools/call`, result normalization, redaction.
- **Runtime assignment:** Antigravity HTTP sharing only.
- **Health monitoring / reconnection:** absent.
- **Error handling:** bounded messages, credential redaction; no structured retry/backoff.
- **Logging:** no persistent MCP logs; stderr captured in memory for stdio errors and redacted.
