# Code Penguin — design and feature rationale

Code Penguin is a Linux/Ubuntu x64 agent-harness CLI (Node.js ≥ 20) that takes
the most useful ideas from existing harnesses and keeps them in one
dependency-light product. This document describes the shipped v0.1 design; see
[ARCHITECTURE.md](ARCHITECTURE.md) for module contracts and testing.

## Product pillars

1. **One auditable loop.** Provider → tool calls → policy → execution → result,
   with deterministic mock coverage for CI.
2. **Provider choice without lock-in.** OpenAI-compatible endpoints (DeepSeek,
   OpenAI, Ollama, vLLM, OpenRouter-style) and the Anthropic Messages protocol.
3. **Safety by construction where possible.** Workspace path confinement,
   read-only/workspace-write modes, approvals, plan mode, hooks that fail closed,
   bounded output, redacted transcripts, and project configuration untrusted by
   default.
4. **Everything is a file.** JSON config, JSONL sessions, Markdown memory,
   shell hooks, and portable checkpoint snapshots.
5. **Installable and offline-friendly.** One bundled JS artifact, user-local
   installer, deterministic release archive, no runtime npm dependencies.

The safety boundary is deliberately documented, not overstated: shell commands
are not OS-sandboxed in v0.1, and the dangerous-command denylist is a
best-effort guard, not a substitute for a VM/container when running untrusted
code.

## What was adopted, and from where

| Source idea | Code Penguin v0.1 |
| --- | --- |
| Claude Code: permission modes, plan mode, project memory, hooks, subagents, MCP | `default/accept-edits/plan/bypass` modes; read-only plans; `PENGUIN.md`/`AGENTS.md`; JSON-stdin shell hooks; explore/general helpers; stdio + HTTP MCP |
| Codex CLI: sandbox modes, approval policy, apply-patch discipline, profiles | `off/read-only/workspace-write`; approve/deny flow; multi-file `applyPatch` with rollback; layered config and profiles |
| Gemini CLI: checkpoints and rewind | `penguin checkpoint create`, `list`, and `rewind` with workspace snapshots |
| Aider: precise edit formats | strict `editFile` and patch context matching; no fuzzy edits |
| OpenHands/SWE-agent: small, well-specified tools | eight focused tools with JSON schemas, bounded output, deterministic tests |
| Goose/opencode: provider variety and local models | provider registry plus configurable base URLs; no hard-coded vendor lock-in |
| Antigravity reference: MCP/browser-first agent IDE | MCP tools are first-class loop tools; commands inherit the process environment; CLI remains the portable core |

## Shipped modules

| Module | Responsibility |
| --- | --- |
| `src/cli.ts` | Commands, flags, REPL, JSON mode, approvals, sessions, checkpoints, config/MCP UX |
| `src/core/loop.ts` | Provider/tool state machine, history validation, compaction, policy integration |
| `src/llm/` | Normalized messages/tool calls, OpenAI-compatible and Anthropic providers |
| `src/tools/` | bash, read, write, strict edit, apply_patch, glob, grep, list_files |
| `src/permissions/` | allow/ask/deny rules, modes, best-effort shell classification |
| `src/sandbox/` | path confinement, denied paths, environment scrubbing |
| `src/sessions/` | JSONL transcripts, resume/list/export/delete, secret redaction |
| `src/checkpoints/` | explicit snapshot and confirmed rewind |
| `src/memory/` | project/user instruction files |
| `src/hooks/` | session/tool lifecycle hooks with env scrubbing and fail-closed parsing |
| `src/mcp/` | JSON-RPC stdio + HTTP clients, namespaced tools, bounded frames |
| `src/subagents/` | scoped explore/general delegates with inherited policy |
| `src/ui/` | plain, TTY, and JSON-safe presentation |
| `src/config/` | defaults → user → trusted project → profile → env → CLI |
| `src/plan/` | plan-mode tool policy |

## Deliberate v0.1 non-goals / roadmap

These appeared in research but are not shipped, and must not be advertised as
working: OS-level shell sandboxing (bwrap/Landlock), streaming token display,
web fetch/search tools, a repository map, automatic git commits, reusable
Markdown skills/custom slash commands, JS plugins, session forking, and
conversation-wide cost dashboards. They are reasonable next milestones; the
current contracts leave room for them without weakening path policy.

## Verification contract

Release verification must run on a frozen commit: `tsc --noEmit`, the full
`node:test` suite through `tsx`, `git diff --check`, deterministic build/release,
offline install into an isolated prefix/HOME, `doctor`, an agent run against a local provider fixture
with write approval, session/checkpoint commands, and uninstall preserving
unrelated files. Security-sensitive project config, hooks, MCP, and path
policies have dedicated regression tests.
