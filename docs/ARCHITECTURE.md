# Penguin Architecture

Single bundled ESM CLI (`dist/penguin.mjs`, zero runtime deps, Node >= 20).

| Module | Responsibility | Status |
|---|---|---|
| `src/cli.ts` | argv parse, command dispatch, exit codes | implemented (scaffold) |
| `src/version.ts`, `src/constants.ts` | version + well-known paths | implemented (scaffold) |
| `src/util/` | log, fs helpers | implemented (scaffold) |
| `src/core/loop.ts` | agent loop: LLM <-> tools state machine | placeholder (M2) |
| `src/llm/` | providers: openai-compat, anthropic, ollama; streaming | placeholder (M2) |
| `src/tools/` | bash, read, write, edit, glob, grep, ls, apply_patch, web, todo, task | placeholder (M2) |
| `src/permissions/` | allow/ask/deny rules, modes, headless policy | placeholder (M3) |
| `src/sandbox/` | off/read-only/workspace-write; path scoping; optional bwrap/docker | placeholder (M3) |
| `src/sessions/` | JSONL transcripts, resume, export, compaction | placeholder (M2) |
| `src/memory/` | PENGUIN.md / AGENTS.md hierarchy | placeholder (M3) |
| `src/hooks/` | session_start/pre_tool/post_tool/stop/compact shell hooks | placeholder (M3) |
| `src/mcp/` | MCP client (stdio + http) | placeholder (M4) |
| `src/subagents/` | named subagents with fresh context | placeholder (M4) |
| `src/ui/` | TTY / plain / --json renderers, REPL | placeholder (M4) |
| `src/config/` | penguin.json schema + merge | placeholder (M2) |

Design spec: docs/DESIGN.md. Feature research: docs/research/.
