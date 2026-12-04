# PENGUIN — Design Specification (v0.1 draft by lead, to be reconciled with research)

> Penguin: an installable agent harness CLI for Linux Ubuntu x64 (Node ≥ 20),
> combining the best features of modern agent harnesses into ONE product.
> Reference environment: the Antigravity IDE folder (agentic IDE) — Penguin is its CLI-native sibling.

## 1. Product pillars

1. **Zero runtime deps** — single-file bundle `dist/penguin.mjs` (esbuild), Node ≥ 20, runs anywhere on Ubuntu x64.
2. **Provider-agnostic** — OpenAI-compatible endpoints (incl. DeepSeek, Ollama, vLLM, OpenRouter) + Anthropic; streaming + tool calls.
3. **Safety-first** — permission engine (allow/ask/deny + modes), sandbox modes, path scoping, bash command classification, headless approval policy.
4. **Everything is a file** — config `penguin.json`, sessions JSONL, memory `PENGUIN.md`/`AGENTS.md`, skills/commands markdown, hooks shell commands. Git-friendly.
5. **Extensible** — hooks, MCP client, subagents, custom slash commands, (later) JS plugins.
6. **Verifiable** — node:test unit + integration suites incl. a **mock LLM server** for deterministic end-to-end agent runs; `penguin doctor`; optional real-model smoke test.

Best-of map (initial): Claude Code → permissions/modes, hooks, MCP, subagents, memory files, plan mode, compaction, headless `-p`, skills, doctor.
Codex CLI → sandbox modes + approval policies, config profiles, apply-patch discipline, `exec` non-interactive mode.
Aider → git auto-commit, repo map, edit-formats with lint-verify. Gemini CLI → checkpoints/rewind, telemetry hooks.
OpenHands/SWE-agent → ACI discipline (small, well-specified tools, retry on failure). Goose → recipes, local models. opencode → provider-agnostic TUI, shareable sessions.

## 2. Architecture (src/ modules)

| Module | Responsibility | Status |
|---|---|---|
| `cli.ts` | argv parse, command dispatch, exit codes | scaffold |
| `core/loop.ts` | agent loop: LLM↔tools state machine, streaming, retries, auto-compact trigger, cost/turn limits | scaffold |
| `llm/` | provider registry + openai-compat/anthropic/ollama; unified stream chunks; usage accounting | scaffold |
| `tools/` | bash, read, write, edit (strict search/replace + unified diff), glob, grep, ls, apply_patch (multi-file), web_fetch, web_search, todo, task(subagent), checkpoint | scaffold registry |
| `permissions/` | rules (tool + bash classifier), modes default/accept-edits/plan/bypass, config merge, ask callback, headless policy | scaffold |
| `sandbox/` | modes off/read-only/workspace-write; path scoping + env scrub + timeouts; optional bwrap/docker if detected; Landlock behind flag | scaffold |
| `sessions/` | JSONL transcripts, meta, resume/list/fork/export-md, compaction (summary blocks) | scaffold |
| `memory/` | hierarchical PENGUIN.md/AGENTS.md (user/project/local), /init generator | scaffold |
| `hooks/` | events session_start/pre_tool/post_tool/stop/compact; shell commands, JSON stdin, matcher, timeout, exit-code policy | scaffold |
| `mcp/` | MCP client (stdio + HTTP), expose server tools to the loop | scaffold |
| `subagents/` | named subagent defs, fresh context, tool subsets, parallel spawn | scaffold |
| `ui/` | TTY renderer (ANSI, diffs, spinners) / non-TTY plain / `--json` machine mode; REPL with slash commands | scaffold |
| `plan.ts` (in core) | plan mode: read-only tools, plan approval gate | planned |
| `checkpoints/` | snapshot workspace before edits (git shadow or copy), /rewind | planned |
| `config/` | penguin.json user+project merge, env PENGUIN_*, profiles | scaffold |
| `skills/` | markdown skills + custom commands from .penguin/commands/*.md | planned |
| `doctor.ts` | environment health check | planned |
| `plugins/` (dir) | local JS plugins registering tools/hooks (post-v1) | reserved |

## 3. CLI surface (v1)

```
penguin                          interactive REPL
penguin run "task" [-p] [--model M] [--provider P] [--mode default|accept-edits|plan|bypass]
                                 [--json] [--max-turns N] [--cwd DIR]
penguin init                     write PENGUIN.md skeleton + .penguin/settings.json
penguin config get|set|list      merged config view
penguin session list|resume ID|export ID [--md] [--json]
penguin mcp list|add|remove|test
penguin skills list
penguin doctor
penguin checkpoint list|rewind
penguin version | help
```
Headless/CI: `penguin run -p "..." --json` (stable JSON events on stdout, approvals resolved by policy, never interactive prompt).

## 4. Config (`penguin.json`, user `~/.penguin/penguin.json` + project `.penguin/settings.json`, deep-merged, project wins)

```json
{ "version": 1,
  "model": { "provider": "openai-compatible", "baseUrl": "https://api.deepseek.com/v1", "name": "deepseek-chat", "apiKeyEnv": "PENGUIN_API_KEY" },
  "permissions": { "default": "ask", "mode": "default", "rules": [ {"tool":"edit","decision":"allow","pattern":"src/**"} ] },
  "sandbox": { "mode": "workspace-write", "denyPaths": ["~/.ssh", "~/.gnupg", ".git/hooks"], "envAllowlist": ["PATH","HOME","LANG","TERM"] },
  "hooks": [ {"event":"post_tool","matcher":"edit","command":"./hooks/notify.sh","timeoutMs":10000} ],
  "mcpServers": { "fs": { "transport":"stdio", "command":"npx", "args":["-y","@modelcontextprotocol/server-filesystem","/tmp"] } },
  "compaction": { "thresholdTokens": 150000 },
  "ui": { "theme": "penguin", "verbose": false },
  "cost": { "warnUsd": 5.0 }
}
```
API keys: **env only** (`PENGUIN_API_KEY`, provider-specific fallbacks ANTHROPIC_API_KEY/DEEPSEEK_API_KEY/OPENAI_API_KEY). Never in config files; doctor checks.

## 5. Security model

- Bash classifier: hard-deny catastrophic patterns (rm -rf on /, sudo, mkfs, dd to /dev/...), ask on package managers/curl|sh in default mode.
- Path scoping: workspace-write confines writes to cwd + PENGUIN_HOME; denyPaths always win; reads unrestricted unless read-only sandbox.
- Sandbox exec: default = timeouts + cwd confinement + scrubbed env; if `bwrap`/docker present → offer isolation; Landlock experimental flag.
- Transcripts redact obvious secrets (Bearer tokens) in logs; `--json` events never embed env values.

## 6. Testing strategy (the "verified" bar)

1. `test/unit/*.test.mjs` — pure modules: parseArgs, permission classifier, edit-format parser, config merge, hooks matcher, session io, cost calc, provider stream normalizer (fixtures).
2. `test/integration/*.test.mjs` — spawn real CLI; **mock LLM HTTP server** scripts multi-turn tool calls (bash→edit→verify) so the full loop runs offline deterministically; session resume/export; init; config; mcp over stdio with a fake server; headless --json events.
3. `test/smoke.mjs` — real-model end-to-end if `PENGUIN_SMOKE_KEY` set; else skipped with clear message.
4. Installer check: install.sh into temp prefix → `penguin --version` from installed path.
5. `npm run typecheck && npm run build && npm test` all green = release gate; doctor runs clean.

## 7. Install story

- `npm install -g penguin-agent-harness` (npm pack tarball, bin symlink via package.json `bin`).
- `install.sh`: fetch tarball (or copy local build) → verify SHA256 → unpack to `~/.penguin/dist` → symlink `~/.local/bin/penguin` (no sudo, PATH check with hint).
- `.deb` packaging optional (post-v1).

## 8. Milestones

- **M1** scaffold/build/test pipeline green (scaffold agent).
- **M2** LLM layer + mock server + core loop + tools(bash/read/write/edit/glob/grep/ls/apply_patch) + sessions JSONL + config. Loop runs end-to-end on mock provider.
- **M3** permissions + sandbox + hooks + memory + plan mode + checkpoints.
- **M4** REPL UI (slash commands, themes, --json), subagents, MCP client, skills/commands, doctor, compaction, repo map (nice-to-have).
- **M5** installer (npm tarball + install.sh), full docs (README/USAGE/SECURITY), full verification pass + optional real-model smoke, release notes.
