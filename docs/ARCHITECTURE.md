# Code Penguin architecture

Code Penguin is a single-process, terminal-first agent harness. TypeScript is
bundled by esbuild into one dependency-free ESM file (`dist/penguin.mjs`);
`bin/penguin.js` is the installed launcher. Runtime dependencies are zero.

## Request flow

```text
argv / REPL
   │
   ├─ parseArgs ── cli command ── loadConfig (defaults → user → project → profile → env → flags)
   │                              ├─ PermissionEngine
   │                              ├─ SandboxManager
   │                              ├─ HookManager
   │                              ├─ Session / Checkpoint store
   │                              └─ createConfiguredProvider
   │
   └─ runAgentLoop
        provider.chat(messages, tool schemas)
          │
          ├─ no tool calls → final answer
          └─ tool calls → pre_tool hook
                          → permission decision / approval callback
                          → built-in path validation
                          → executeTool or MCP call
                          → post_tool hook
                          → tool result message → next provider turn
```

The loop owns turn limiting, abort handling, message compaction, usage totals,
session persistence (`onMessage`), UI events, and the final result. It is
provider-agnostic: tests inject a deterministic provider, production resolves one
from configuration.

## Modules

| Module | Responsibility |
| --- | --- |
| `src/cli.ts` | Commands, argument parsing, layered config, approvals, REPL, JSON mode |
| `src/core/loop.ts` | Agent loop, history validation, compaction, permission/sandbox integration |
| `src/llm/provider.ts` | Normalized messages/tool calls/responses and provider contract |
| `src/llm/openaiCompatible.ts` | OpenAI-compatible HTTP provider, retries, redacted errors |
| `src/llm/anthropic.ts` | Anthropic Messages provider |
| `src/llm/localMock.ts` | Deterministic offline provider used by tests |
| `src/tools/` | Built-in tools, safe paths, atomic writes, patches, bounded output |
| `src/permissions/` | Rule matching and dangerous bash classification |
| `src/sandbox/` | Bubblewrap launcher, seccomp, path checks and sandbox diagnostics |
| `src/runtime/` | Versioned core prompt and separate user, project and task layers |
| `src/config/` | Schema, deep merge, layering, validation, durable settings |
| `src/sessions/` | Bounded JSONL transcripts, resume/export/delete |
| `src/checkpoints/` | Private bounded snapshots, completeness tracking, and exact-ID rewind |
| `src/memory/` | Project/user `PENGUIN.md` and `AGENTS.md` loading |
| `src/hooks/` | Lifecycle shell hooks with fail-closed timeout handling |
| `src/mcp/` | JSON-RPC MCP clients (stdio and HTTP) and namespaced tools |
| `src/subagents/` | Isolated helper loops with bounded parallel execution |
| `src/plan/` | Read-only planning-mode tool policy |
| `src/ui/` | Null/terminal event rendering; status stays on stderr |

## Security invariants

1. **One tool execution path.** Built-in and MCP tools pass hooks, permissions,
   and built-in path validation before execution. Plan mode removes mutating
   tools from the advertised set and rejects them again at execution time.
2. **Path confinement.** File tools resolve paths against the workspace and
   reject paths that leave it or contain symlink components. Writes are atomic
   and patches roll back on a mismatch.
3. **Approval is not bypass.** `--yes` skips the ask prompt but not the
   best-effort dangerous-command denylist. The denylist is heuristic and is not
   an OS security boundary. Read-only mode rejects mutating tools and bash.
4. **Provider secrets are environment-only.** Config accepts the env var name,
   not its value. Bash and MCP child environments are scrubbed of
   credential-shaped variables unless explicitly allowlisted; explicit MCP
   `env`/`headers` values are trusted configuration, not a secret store. Session
   transcripts redact common credential shapes and are written with owner-only
   permissions.
5. **Fail closed.** Hook timeouts, hook failures, malformed guard responses,
   invalid matchers, permission errors, and malformed tool arguments deny the
   action instead of silently allowing it.
6. **Bounded resources.** Tool output, command runtime, memory files, session
   records, checkpoints, and model turns have hard limits. Checkpoint rewind
   deletes uncaptured files only when the manifest records a complete,
   nonempty capture. Checkpoints exclude default and configured denied paths.
   Bash and shell hooks in protected modes use Bubblewrap. A failed launcher
   never starts the target on the host.
7. **No network during install.** `install.sh` packs the local checkout and uses
   a temporary npm cache; the release tarball is installable without npm access.
8. **Repository settings are untrusted.** Hooks, MCP servers, provider routing,
   permission policy, and sandbox policy from `.penguin/settings.json` are
   ignored unless the user opts in with `--trust-project`. Saving project
   settings writes only the presentation-safe subset.

See [Linux sandbox and agent runtime](SANDBOX.md) for active namespaces, mounts,
seccomp, trusted extension boundaries, and the layered prompt contract.

## Testing

Tests import TypeScript sources directly through `tsx` and exercise real child
processes for bash, hooks, and MCP. Important suites include:

- CLI end-to-end with the mock provider, sessions, approvals, checkpoints, and
  JSON output (`test/cli/`)
- agent loop permissions, plan mode, abort, compaction, and history validation
- provider wire format against a local HTTP server, including error redaction
- tool traversal/symlink rejection, atomic patch rollback, and command timeout
- JSONL session and checkpoint lifecycle
- installer/release through an isolated prefix and real npm pack/install
- subagent isolation/concurrency and hook fail-closed behavior
