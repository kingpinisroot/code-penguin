# Penguin Architecture

Penguin is a single-process CLI agent harness. The TypeScript sources are
bundled by esbuild into one dependency-free ESM file (`dist/penguin.mjs`)
that `bin/penguin.js` loads at runtime.

| Module | Responsibility | Status |
| --- | --- | --- |
| `src/cli.ts` | Argument parsing and command dispatch | implemented (stubs) |
| `src/version.ts` | Version constant | implemented |
| `src/constants.ts` | Shared filesystem paths and file names | implemented |
| `src/util/log.ts` | Timestamped, leveled logging | implemented |
| `src/util/fsx.ts` | Async filesystem helpers | implemented |
| `src/core/loop.ts` | Agent loop orchestration | placeholder |
| `src/llm/provider.ts` | LLM provider abstraction and registry | placeholder |
| `src/tools/index.ts` | Tool registry and specifications | placeholder |
| `src/permissions/index.ts` | Permission decisions and rules | placeholder |
| `src/sandbox/index.ts` | Sandbox modes and configuration | placeholder |
| `src/sessions/index.ts` | Session metadata | placeholder |
| `src/config/index.ts` | Config schema and defaults | placeholder |
| `src/memory/index.ts` | Memory file conventions | placeholder |
| `src/hooks/index.ts` | Session/tool lifecycle hooks | placeholder |
| `src/mcp/index.ts` | MCP server definitions | placeholder |
| `src/subagents/index.ts` | Subagent definitions | placeholder |
| `src/ui/index.ts` | UI event stream abstraction | placeholder |

Every placeholder module exports a typed stub or interface only; no logic is
implemented yet. Add real implementations module by module, keeping the
public interfaces stable where possible.
