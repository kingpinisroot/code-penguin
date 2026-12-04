# Agent-Harness Feature Matrix & Penguin Recommendations

*Project Penguin — installable AI agent harness CLI for Linux Ubuntu x64 (Node.js/TypeScript, bundled single-file CLI, zero runtime deps for end users). Combines the BEST features of existing agent harnesses into one CLI.*

This document:
1. **(a)** Per-harness feature sections — genuinely best/copy-worthy features and implementation patterns (mechanism, config shape, defaults), plus install story.
2. **(b)** Consolidated feature matrix table (feature × harness).
3. **(c)** Prioritized recommendation for Penguin: MUST (v1), SHOULD (v1.1), NICE (later), grouped by subsystem.

Sources are cited inline as markdown links. Plain text, real unicode characters, no `\uXXXX` escapes.

> **Scope note:** Penguin targets Linux Ubuntu x64. Install stories reflect the canonical/official install path for each harness as documented (npm global, curl installer, .deb, standalone binary, etc.). Where an entry is based on secondary/summarized material rather than a primary doc page, it is flagged "(secondary)".

---

## (a) Per-harness feature sections

### 1. Anthropic Claude Code — `https://code.claude.com/docs/en/`

Claude Code is Anthropic's terminal coding agent (Node.js). It defines much of the modern agent-harness vocabulary.

**Best/copy-worthy features & implementation patterns:**

| Feature | Mechanism / config shape / defaults |
|---|---|
| **Permission modes** | Five modes set at startup: `default` (= manual, prompt before most edits/commands/network), `acceptEdits` (auto-approve reads + file edits + common filesystem commands), `plan` (reads only until a plan is approved), `auto` (background classifier model reviews every action; built-in default since v2.1.283), `dontAsk` (pre-approved tools only, anything else denied), `bypassPermissions` (everything, containers/VMs only). Config via `permissions.defaultMode` in settings JSON; `--permission-mode` flag; cycle at runtime with Shift+Tab. Protected paths (`.git`, `.claude`, `~/.ssh`, `.env`, etc.) prompt in every mode except `bypassPermissions`; deny rules block in every mode. See [permission modes](https://code.claude.com/docs/en/permission-modes). |
| **Hooks** | Lifecycle events: `PreToolUse`, `PostToolUse`, `UserPromptSubmit`, `SessionStart`, `PreCompact`, `Stop`, `SubagentStop`, `Notification`. Each hook = shell command, HTTP endpoint, MCP tool call, LLM prompt, or subagent. JSON input/output on stdin/stdout; `PreToolUse` can return `"allow"`, `"deny"`, or `"update"` (mutate tool input); async hooks don't block; HTTP hooks POST to an endpoint. Configured in `~/.claude/settings.json` (user) or `.claude/settings.json` (project). See [hooks reference](https://code.claude.com/docs/en/hooks). |
| **MCP** | Servers declared per-project in `.mcp.json` (stdio/http/sse) plus user config; `requiresUserInteraction` flag marks interactive tools; organization controls can set connector tools to `ask`. See [MCP docs](https://code.claude.com/docs/en/mcp). |
| **Subagents / Task tool** | `Task` tool spawns a subagent with its own context window and optional instruction file; subagents can keep their own automatic memory (`systemPrompt`/`memory` per subagent). See [sub-agents](https://code.claude.com/docs/en/sub-agents). |
| **CLAUDE.md memory** | `CLAUDE.md` (repo root, and nested dirs) is read at session start as persistent project instructions; `.claude/` stores auto memory per project; `AGENTS.md` is also honored. See [memory](https://code.claude.com/docs/en/memory). |
| **Plan mode** | `claude --permission-mode plan`: Claude proposes a plan (edits) that the user must approve before any edit runs; blocks file edits until approved. See [permission modes](https://code.claude.com/docs/en/permission-modes). |
| **Compaction** | Conversation compaction: older turns are summarized/compressed to keep context within budget; `PreCompact` hook fires before compaction. |
| **Headless `-p`** | `claude -p "<prompt>"` non-interactive mode; `--output-format stream-json` / `text`; `--allowedTools` for CI auto-approval; exits after one turn unless `--continue`. See [headless](https://code.claude.com/docs/en/headless). |
| **Checkpoints** | Automatic checkpoint before each user prompt; file edits tracked so you can rewind/restore prior states; `/rewind` and checkpoint list. See [checkpointing](https://code.claude.com/docs/en/checkpointing). |
| **Skills** | `SKILL.md` (YAML frontmatter + Markdown instructions) + optional `scripts/` and `references/`; progressive disclosure (frontmatter always in system prompt; full skill loaded on demand). See [complete guide to building skills](https://resources.anthropic.com/hubfs/The-Complete-Guide-to-Building-Skill-for-Claude.pdf). |
| **Output styles** | Named output style configs that shape tone/format of responses. |
| **Install story** | Native installer: `curl -fsSL https://claude.ai/install.sh \| bash` (macOS/Linux), PowerShell on Windows; historically `npm install -g @anthropic-ai/claude-code` (migrating to native). See [install guide](https://www.morphllm.com/install-claude-code). |

**Install story:** Native shell installer (curl | bash) on Linux/macOS; PowerShell on Windows; standalone npm package also exists. Requires Node.js. End-user story: one command, then `claude` on PATH.

---

### 2. OpenAI Codex CLI — `https://developers.openai.com/codex/`

OpenAI's terminal coding agent (Rust). Zero-config feel; strong sandbox and approval-policy model.

**Best/copy-worthy features & implementation patterns:**

| Feature | Mechanism / config shape / defaults |
|---|---|
| **Sandbox modes** | Three sandbox levels: `read-only` (read + search, no writes/network), `workspace-write` (default: read anywhere, write inside workspace dir only, no network unless allowed), `danger-full-access` (full host access). Set via `--sandbox` flag or config. See [Codex sandbox](https://developers.openai.com/codex/sandbox). |
| **Approval policies** | Per-command/tool approval rules; `allow`/`deny` patterns for bash commands; exec non-interactive mode for CI; `exec` tool runs commands without a shell (no interactive prompts). See [exec policy](https://developers.openai.com/codex/exec-policy) and [exec](https://developers.openai.com/codex/exec). |
| **config.toml profiles** | `~/.codex/config.toml` shared by CLI and IDE extension. Precedence: CLI flags → profile values → root-level config.toml values → built-in defaults. Profiles (`[profile.<name>]`) let users switch model/tool/sandbox presets. State under `CODEX_HOME` (~/.codex). See [config docs](https://developers.openai.com/codex/config-basic) and [spec summary](https://raw.githubusercontent.com/jikig-ai/soleur/f4302a681b14c0bc47b312d6312a16b2c4098d63/knowledge-base/project/specs/external/codex.md). |
| **apply-patch format** | File-editing via a unified diff-style `apply_patch` tool (`*** Add File`, `*** Update File` with `@@` hunks, `*** Move to`, `*** Delete File`), lenient context matching, applies all writes at once, never through symlinks. See [patch spec](https://pkg.go.dev/github.com/viktordanov/uah@v1.16.0/internal/patch#FileDiff). |
| **exec non-interactive mode** | `codex exec "<prompt>"` — runs a prompt non-interactively for CI/automation; returns JSON. See [exec](https://developers.openai.com/codex/exec). |
| **MCP** | `mcp_servers` in config.toml; MCP tool calls treated as first-class tools. See [MCP](https://developers.openai.com/codex/mcp). |
| **Skills / prompts** | Custom prompts and skills for reusable agent behavior. See [skills](https://developers.openai.com/codex/skills). |
| **AGENTS.md** | Reads `AGENTS.md` from repo root as project instructions. See [AGENTS.md guide](https://developers.openai.com/codex/guides/agents-md). |
| **Install story** | `curl -fsSL https://openai.com/install/codex | sh` (curl script), `brew install codex`, `npm install -g @openai/codex` (historically), standalone binary. Native binary preferred. |

**Install story:** curl installer script on Linux/macOS, Homebrew, npm, standalone binary. One-command install.

---

### 3. Google Gemini CLI — `https://geminicli.com/`

Google's terminal agent built on Gemini (Node.js). Big native context window; OpenTelemetry telemetry; extensions.

**Best/copy-worthy features & implementation patterns:**

| Feature | Mechanism / config shape / defaults |
|---|---|
| **Built-in tools** | File-system tools (read/write/edit), web search (`google_web_search`), shell command execution, memory tool. Tools invoked automatically; mutating tools require manual confirmation (diff/command shown first). See [tools reference](https://geminicli.com/docs/reference/tools/). |
| **GEMINI.md** | `GEMINI.md` at repo root (and nested) as project memory/instructions, read at session start (analogous to CLAUDE.md / AGENTS.md). |
| **Checkpointing** | Session checkpoints; rewind to prior states. |
| **Telemetry** | Built-in OpenTelemetry (logs, metrics, traces) — export to GCP, Jaeger, Prometheus, Datadog. See [telemetry](https://github.com/google-gemini/gemini-cli/blob/7cfb85f9512be2083075c153ea0585d2c1a5df42/docs/cli/telemetry.md). |
| **Extensions** | Extension system for adding capabilities/tools. |
| **Big-context handling** | Native ~1M token context window; file inclusion via `@` commands and `!` shell commands. |
| **Slash commands** | Built-in slash commands for common actions. |
| **Install story** | `npm install -g @google/gemini-cli` (Node.js 20+), `npx @google/gemini-cli`, Homebrew `brew install gemini-cli`. |

**Install story:** npm global / npx on Linux (Node.js 20+); Homebrew. Not a single binary.

---

### 4. Aider — `https://aider.chat/`

Terminal pair-programmer that edits a local git repo (Python/LiteLLM). Git-native; strong repo-map and diff/edit formats.

**Best/copy-worthy features & implementation patterns:**

| Feature | Mechanism / config shape / defaults |
|---|---|
| **Git auto-commit** | Every AI edit is committed to git with a descriptive message; `/undo` reverts; changes reviewable with normal git tools. |
| **Repo map** | tree-sitter static syntax analysis extracts `def`/`ref` tags per file; NetworkX PageRank scores files by "referenced importance" to build a compact repo map fitting context; diskcache (SQLite) keyed by path+mtime; weight multipliers (mentioned symbols ×10, long names ×10, private ×0.1, over-defined ×0.1). Secondary summary: [aider research](https://raw.githubusercontent.com/shenxingy/Clade/63dd14b4f769d31b438c1f210f7116dcfbc2a0a8/docs/research/2026-03-30-aider-research.md). |
| **Diff/edit formats** | Multiple edit formats: whole-file, `udiff` (unified diff), `diff` — model picks the right granularity. |
| **Architect mode** | Two-model split: Architect model reasons about the solution; Editor model produces concrete edit instructions. SOTA on aider's editing benchmark (o1-preview Architect + DeepSeek/o1-mini Editor = 85%). See [architect](https://aider.chat/2024/09/26/architect.html). |
| **Lint/test-after-edit** | Runs a linter after each edit; configurable test command after edits. |
| **Watch mode** | Takes instructions written as code comments from any IDE/editor (file-watch driven). |
| **Model agnostic** | LiteLLM backend — works with OpenAI, Anthropic, Gemini, DeepSeek, local models, etc. BYOK (bring your own API key). |
| **Install story** | `pip install -U aider-chat`, `pipx install aider-chat`, `uv tool install aider-chat`, one-liner `curl -LsSf https://aider.chat/install.sh | sh`, `aider-install` (recommended, Python env isolation). |

**Install story:** pip / pipx / uv / curl one-liner on Linux; Python required. Not a single binary.

---

### 5. OpenHands / SWE-agent — agent-computer interface & sandboxed execution

OpenHands (formerly OpenDevin) — `https://docs.openhands.dev/`; SWE-agent — `https://swe-agent.com/`. Research-oriented agent platforms.

**Best/copy-worthy features & implementation patterns:**

| Feature | Mechanism / config shape / defaults |
|---|---|
| **ACI (Agent-Computer Interface)** | SWE-agent's core idea: a well-designed set of tools + interaction format (the ACI) dramatically improves agent performance; baseline agent without tuned ACI does much worse. ACI is iterated empirically. See [ACI background](https://swe-agent.com/latest/background/aci/). |
| **Event-sourced architecture** | OpenHands: EventStream with event types (Action, Observation, etc.); FileStore persists one file per event under `<conversation_dir>/events/<id>.json`; in-memory page cache (25 events/page). AgentController drives the loop. Secondary summary: [openhands architecture](https://raw.githubusercontent.com/shenxingy/Clade/33bba56feb707b2e6ac956b51e9fbd12500eadf7/docs/research/2026-03-30-openhands-architecture.md). |
| **Sandboxed docker execution** | `DockerRuntime` runs the agent in a Docker container with an `action_execution_server`; `RemoteRuntime` for remote API/warm pool; `LocalRuntime` in-process (V1 default). Container isolates file/system operations. |
| **Browser tool** | `BrowserTool` for web browsing inside the agent loop. |
| **Evaluation / trajectory** | Built-in eval harness; trajectories recorded as event streams for replay and SWE-bench scoring. |
| **Condenser** | Context condensation to fit long sessions in window. |
| **Install story** | `pip install -U openhands-sdk openhands-tools` (uv prerequisite); Docker for sandboxed runs. Not a CLI binary for end users — it's a Python SDK/framework. |

**Install story:** pip/uv + Docker; targets developers building agents, not end-user CLI install.

---

### 6. Block Goose — `https://goose-docs.ai/` (GitHub: `https://github.com/aaif-goose/goose`)

Block's open agent (now Agentic AI Foundation at Linux Foundation). Rust core, native binary, CLI + desktop app, ACP (Agent Client Protocol), MCP-first extensions, recipes, multi-provider incl. local Ollama.

**Best/copy-worthy features & implementation patterns:**

| Feature | Mechanism / config shape / defaults |
|---|---|
| **MCP-first extensions** | Connect tools/data via MCP (stdio/http/sse); `goose acp` runs goose as an agent backend over ACP for your own app. oi-kit (Rust) = reusable components: state machine, operations, tools, model providers, context management. Python/Kotlin bindings for providers/streaming/compaction. See [README](https://raw.githubusercontent.com/block/goose/main/README.md). |
| **Recipes** | YAML-based recipes define agent behavior/workflows (preconfigured providers, extensions, branding). Custom Distributions doc. |
| **Permission modes** | Smart approve / monitor / fully-autonomous permission modes (human-in-the-loop options). OpenCode comparison: OpenCode base policy lets agents edit/run without asking except `.env`; Goose starts in "Completely Auto..." mode. Secondary: [OpenCode vs Goose](https://theaiagentindex.com/compare/opencode-vs-goose). |
| **Multi-provider** | 85+ providers: Anthropic, OpenAI, Gemini, OpenRouter, Amazon Bedrock; run local models in-process without Ollama/separate server. |
| **Install story** | Desktop app (macOS/Linux/Windows); CLI one-liner `curl -fsSL https://github.com/aaif-goose/goose/releases/download/stable/download_cli.sh \| bash`; Homebrew `block-goose-cli`; standalone binary. |

**Install story:** curl installer script on Linux; Homebrew; standalone native binary; desktop app. One-command CLI install.

---

### 7. OpenCode / charmbracelet crush — TUI design & provider-agnostic

OpenCode (Anomaly) — `https://opencode.ai/docs/`; Crush (charmbracelet) — `https://github.com/charmbracelet/crush`.

**Best/copy-worthy features & implementation patterns:**

| Feature | Mechanism / config shape / defaults |
|---|---|
| **TUI design** | OpenCode TUI: SolidJS + theopentui; responsive, native, themeable; multi-session support; shareable session links; LSP integration for extra code context. Crush: Bubble Tea TUI, session-based (multiple work sessions/contexts per project), LSP-enhanced context, extensible via MCP (stdio/http/sse). See [OpenCode TUI](https://www.cubic.dev/wikis/sst/opencode?page=terminal-ui) and [Crush README](https://github.com/charmbracelet/crush/blob/759183839754ea54ac3b421206817cc0714cb0c8/README.md). |
| **Client/server** | OpenCode: client/server architecture — TUI is a frontend to core agent logic; `opencode pair` connects web UI to CLI via local auth link (expires 5 min). |
| **Shareable sessions** | Session links let you share/resume agent sessions. |
| **Provider-agnostic models** | Built-in support for many LLM providers; `/connect` in TUI; custom providers in config; OpenCode Console for model access. |
| **Skills / commands / plugins** | OpenCode: skills, commands, plugins, themes, formatters, MCP servers, snapshots, compaction, warming. Crush: MCP extensibility. |
| **Install story** | OpenCode: `curl -fsSL https://opencode.ai/v2/install \| bash`; `brew install opencode`; `npm install -g @opencode/cli`; standalone CLI binary (Linux glibc/musl x64/ARM64); .deb/.rpm/AppImage desktop; Docker `ghcr.io/anomalyco/opencode:2.0.0`. Crush: `brew install charmbracelet/tap/crush`; `npm install -g @charmland/crush`; yay/nix/freebsd/scoop/winget. |

**Install story:** OpenCode: curl one-liner / Homebrew / npm / standalone binary / Docker. Crush: Homebrew / npm global / distro packages.

---

### 8. Cline / Roo Code / Kilo Code — VS Code agent patterns

Cline — `https://cline.bot/` (GitHub `cline/cline`); Roo Code (fork of Cline); Kilo Code (fork of both).

**Best/copy-worthy features & implementation patterns:**

| Feature | Mechanism / config shape / defaults |
|---|---|
| **Plan / Act modes** | Plan mode (reason/propose, no edits) then Act mode (execute edits); human-in-the-loop approval at every step. |
| **Checkpoints** | Checkpoint system via shadow Git repos — compare/restore workspace state; 26 built-in tools; MCP first-class. |
| **Context window management** | Context condensing/focusing to keep long sessions within the window. |
| **46 LLM providers** | Widest provider coverage; BYOK API keys; swap providers mid-task. |
| **Orchestrator / Boomerang Tasks (Roo/Kilo)** | Orchestrator mode decomposes complex work into specialized sub-agents, each in isolated conversation context; sub-agent returns only a summary (`attempt_completion`), never the full context. Secondary: [other harnesses lessons](https://raw.githubusercontent.com/bobmatnyc/trusty-tools/refs/heads/main/docs/trusty-agents/research/other-harnesses-lessons.md). |
| **Custom modes (Roo)** | Architect (planning), Debug, Q&A modes; mode-based multi-agent architecture. |
| **Install story** | VS Code extension (VS Code / OpenVSX); JetBrains via enterprise tier; CLI/terminal variant. Not a standalone Linux CLI binary by default. |

**Install story:** VS Code extension (marketplace), not a standalone installable CLI for Linux end users.

---

### 9. Cursor agent mode + Warp agent mode + Kiro — brief

| Harness | Notable features | Install story |
|---|---|---|
| **Cursor agent mode** (`cursor.sh`) | Background agents (parallel local/worktree/cloud agents), `.cursor/rules/*.mdc` rule files (must have frontmatter), `AGENTS.md`, `.cursor/skills/`, `.cursor/agents/`, `.cursor/hooks.json`, cloud rules, specs. Secondary: [Cursor best practices](https://github.com/jnMetaCode/ai-coding-guide/blob/main/cursor/README.en.md). | Desktop app download (macOS/Linux/Windows); not a standalone CLI. |
| **Warp agent mode** (`warp.dev`) | Agentic terminal (Rust-based GUI terminal) + separate `oz` CLI for headless/cloud agent runs; Warp Drive for shared rules/blocks. Desktop app for interactive; `oz` binary for CI. | Desktop app + `oz` CLI binary; downloads page. |
| **Kiro** (`kiro.dev`) | Spec-driven development: specs as artifacts, EARS requirements, design tasks, hooks; specs prove useful for refactoring/productionizing "vibe code." | IDE plugin (VS Code/JetBrains); not a standalone CLI. |

---

### 10. DeepSeek-compatible tool-calling APIs — `https://api-docs.deepseek.com/`

DeepSeek API is OpenAI-compatible (`base_url = https://api.deepseek.com`) plus an Anthropic-compatible format (`base_url = https://api.deepseek.com/anthropic`).

**Key facts for Penguin (a Node.js/TypeScript CLI):**

| Aspect | Detail |
|---|---|
| **OpenAI-compatible chat completions** | `POST https://api.deepseek.com/chat/completions` with standard OpenAI `tools`/`tool_choice`/`function` calling. Models: `deepseek-chat`, `deepseek-reasoner`, `deepseek-flash`, `deepseek-v4-pro`. See [tool calls](https://api-docs.deepseek.com/guides/tool_calls/). |
| **Anthropic-compatible Messages API** | `https://api.deepseek.com/anthropic` — lets Claude Code/OpenCode-style agents use DeepSeek models; `claude-opus*` → `deepseek-v4-pro`, other `claude*` → `deepseek-flash`; `thinking` `{type: enabled/disabled}`, `budget_tokens` ignored; `defer_loading` keeps tools out of prompt until loaded; server tools `deepseek_web_search`/`deepseek_read_url` run server-side (no client execution). See [Anthropic API guide](https://api-docs.deepseek.com/guides/anthropic_api/). |
| **Context caching on disk** | Caches repeated inputs on disk; cache hits billed at $0.014/M tokens (~1/10th price). Reduces agent context cost. See [context caching news](https://api-docs.deepseek.com/news/news0802.md). |
| **Thinking mode** | `thinking: {type: "enabled"|"disabled"}`; `temperature` fixed at 1.0 in thinking mode. |
| **FIM (fill-in-the-middle) beta** | `POST /beta/completions` with prefix/suffix for infill edits. |
| **JSON output mode** | `response_format: {type: "json_object"}`. |
| **Integration pattern for agent CLIs** | Agent CLIs (Claude Code, OpenCode, Codex, Aider via LiteLLM) integrate DeepSeek by pointing the OpenAI/Anthropic SDK at DeepSeek's `base_url` with an API key; tool schemas map 1:1 to OpenAI function calling. Penguin can do the same with zero extra deps (Node `fetch` or undici). |

**Install story:** API-only (no install); sign up at platform.deepseek.com, get API key, set `DEEPSEEK_API_KEY`.

---

## (b) Consolidated feature matrix

| Feature (subsystem) | Claude Code | Codex CLI | Gemini CLI | Aider | OpenHands / SWE-agent | Goose | OpenCode / Crush | Cline / Roo / Kilo | Cursor / Warp / Kiro | DeepSeek API |
|---|---|---|---|---|---|---|---|---|---|---|
| **Core loop** | Agentic loop + auto mode classifier | Agentic loop + exec | Agentic loop + tools | Git-commit edit loop | Event-stream ACI loop | State machine + operations | Client/server agent loop | Plan → Act loop | Background agents | — (API) |
| **Sandbox / permissions** | 6 modes (default/acceptEdits/plan/auto/dontAsk/bypass), protected/critical paths, deny rules | read-only / workspace-write / danger-full-access; approval policies | Mutating tools need manual confirmation | Git commits as undo; no sandbox | Docker runtime isolation | Smart approve / monitor / autonomous | Permissions + policies | Human-in-the-loop every step | — | — (API) |
| **Config format** | JSON settings (user + project) | config.toml profiles | settings.json | `.aider.conf.yml` + args | Python config / env | Recipes (YAML) + config | JSON config | VS Code settings JSON | GUI settings | Env + API key |
| **Memory / rules** | CLAUDE.md + auto memory + subagent memory | AGENTS.md | GEMINI.md | Repo map (tree-sitter + PageRank) | Event store / condenser | Recipes | AGENTS.md + instructions | .clinerules / modes | .mdc rules + AGENTS.md | System prompt |
| **Hooks** | Pre/Post tool, prompt, session, compact (shell/HTTP/MCP/LLM) | Managed hooks | — | — | — | — | Hooks/plugins | hooks.json | hooks | — |
| **MCP** | .mcp.json stdio/http/sse | mcp_servers in config.toml | Extensions | — | — | MCP-first (stdout/http/sse) | MCP servers | MCP first-class | MCP | — |
| **Subagents** | Task tool + memory | — | — | — | — | — | Commands/skills | Orchestrator/Boomerang | Agents window | — |
| **Context mgmt** | Compaction + PreCompact hook | — | 1M context + @/! | Repo map (tree-sitter+PageRank) | Condenser | oi-kit context mgmt | Compaction + snapshots | Context condensing | Cloud rules | Context caching (disk) |
| **Plan mode** | `--permission-mode plan` | — | — | Architect/Editor split | ACI design | — | — | Plan/Act | Specs (Kiro) | — |
| **Checkpoints** | Auto checkpoint per prompt + rewind | — | Checkpointing | Git commits (undo) | Event stream replay | — | Snapshots | Shadow-git checkpoints | — | — |
| **CLI / TUI** | Terminal TUI + headless -p | Terminal + exec | Terminal TUI | Terminal | SDK (not CLI) | CLI + desktop app | TUI (SolidJS/theopentui) / Crush Bubble Tea | VS Code extension | GUI terminal (Warp) + oz CLI | API |
| **Headless / CI** | `-p` + `--allowedTools` + `--output-format stream-json` | `exec` non-interactive JSON | — | — | SDK eval/trajectory | `goose acp` | `opencode pair` web | — | `oz` headless CLI | API |
| **Installer** | curl \| bash native installer (Linux) | curl / brew / npm / binary | npm global / npx | pip / pipx / uv / curl | pip + Docker | curl \| bash / brew / binary | curl / brew / npm / binary / deb/rpm | VS Code extension | Desktop app | API key |
| **Telemetry / cost** | — | — | OpenTelemetry | — | Eval/trajectory | Diagnostics | — | — | — | Usage in responses |
| **Doctor / LSP** | — | — | — | — | — | — | LSP integration (Crush/OpenCode) | — | — | — |

*Legend: — = not a primary feature of that harness; "API" = DeepSeek is an API, not a CLI harness.*

---

## (c) Prioritized recommendation for Penguin

Penguin = installable AI agent harness CLI for Linux Ubuntu x64, Node.js/TypeScript, bundled single-file CLI, zero runtime deps for end users. Recommendation grouped by subsystem.

### Core-loop
- **MUST (v1):** Agentic think→act→observe loop with tool calling (OpenAI-compatible function calling); non-interactive headless mode (`penguin -p "<prompt>"` + JSON output, `--allowedTools` for CI); single bundled binary with zero runtime deps (NEXE/pkg-style bundling of the Node app).
- **SHOULD (v1.1):** Plan mode (propose edits, user approves before applying); acceptEdits mode (auto-approve file edits) — modeled on Claude Code's permission modes.
- **NICE (later):** Auto mode with a lightweight local classifier model (optional); two-model Architect/Editor split (Aider pattern).

### Tools
- **MUST (v1):** Read/write/edit files, shell command execution (bash), web search (DeepSeek `deepseek_web_search` server tool), file search (ripgrep/grep), apply-patch diff format (Codex `apply_patch` style: `*** Add File` / `*** Update File` with `@@` hunks).
- **SHOULD (v1.1):** MCP client (stdio/http/sse) so any MCP server works; FIM (fill-in-the-middle) edits for infill; browser tool (lightweight).
- **NICE (later):** LSP integration for code context (Crush/OpenCode pattern); code-execution tool result blocks (server-side).

### Permissions / sandbox
- **MUST (v1):** Three sandbox levels mirroring Codex: `read-only`, `workspace-write` (default), `danger-full-access`; per-command allow/deny approval policies; protected-path list (`.git`, `~/.ssh`, `.env`, etc.) that prompts in every mode except danger-full-access.
- **SHOULD (v1.1):** Claude Code-style permission modes (default/acceptEdits/plan/auto/dontAsk/bypass) with `permissions.defaultMode` config; Shift+Tab-style cycle at runtime; critical-path `rm` protection.
- **NICE (later):** Classifier-based auto mode (optional local model); sandbox auto-allow mode.

### Sessions
- **MUST (v1):** Session persistence (resume by id), chat history saved to disk, working-directory-scoped sessions, `penguin --continue`.
- **SHOULD (v1.1):** Shareable session links (OpenCode `opencode pair` pattern); multiple sessions per project (Crush session-based).
- **NICE (later):** Cross-session messaging; background/headless sessions (Cline background-agent pattern).

### Memory / rules
- **MUST (v1):** `PENGUIN.md` (and `AGENTS.md`/`CLAUDE.md` fallback) read at session start as project instructions; per-project memory store.
- **SHOULD (v1.1):** Repo map via tree-sitter + PageRank scoring (Aider pattern) compressed into context; weight multipliers for symbol importance.
- **NICE (later):** Subagent memory per subagent; conversation title auto-generation (DeepSeek extension).

### Hooks
- **MUST (v1):** `PreToolUse` and `PostToolUse` shell hooks with JSON stdin/stdout; `PreToolUse` can allow/deny/update tool input; configured in project `penguin.json` (user + project layering).
- **SHOULD (v1.1):** `UserPromptSubmit`, `SessionStart`, `PreCompact` hooks; HTTP hook endpoints; async (non-blocking) hooks.
- **NICE (later):** LLM-prompt hooks and subagent hooks; managed hooks only mode.

### MCP
- **MUST (v1):** MCP client supporting stdio and HTTP/SSE servers; server config in `penguin.json` `mcpServers` (Claude Code `.mcp.json` shape); `requiresUserInteraction` flag for interactive tools.
- **SHOULD (v1.1):** MCP tool hooks; organization-style controls to set connector tools to `ask`.
- **NICE (later):** `goose acp`-style ACP server mode so Penguin can be an agent backend for other apps.

### Subagents
- **MUST (v1):** `Task`-style subagent tool: spawn a subagent with its own context window and optional instruction file; returns only a summary.
- **SHOULD (v1.1):** Orchestrator/Boomerang mode (Roo/Kilo) — PM agent decomposes work into specialized sub-agents in isolated contexts.
- **NICE (later):** Subagent memory; custom modes (Architect/Debug/Q&A).

### Context management
- **MUST (v1):** Conversation compaction (summarize older turns); `PreCompact` hook; max-context budget config.
- **SHOULD (v1.1):** Repo-map compression (tree-sitter + PageRank); DeepSeek disk context caching to cut API cost.
- **NICE (later):** Adaptive compaction; focus chains (Cline context focusing).

### Plan mode
- **MUST (v1):** `penguin --permission-mode plan` — propose a plan, require user approval before any edit; plan files stored under `~/.penguin/plans/`.
- **SHOULD (v1.1):** Plan/act separation with two-model option (Architect/Editor).
- **NICE (later):** Spec-driven development artifacts (Kiro specs + EARS requirements + hooks).

### Checkpoints
- **MUST (v1):** Automatic checkpoint before each user prompt; file-edit tracking; `/checkpoints` list + `/rewind <id>` to restore prior state; shadow-git approach (Cline) or git-commit approach (Aider) — pick git commits since Penguin runs on a git repo by default.
- **SHOULD (v1.1):** Compare/restore workspace state between checkpoints; checkpoint per tool-call batch.
- **NICE (later):** Event-sourced trajectory storage (OpenHands/SWE-agent) for replay and eval.

### CLI / TUI
- **MUST (v1):** Terminal CLI (not GUI); `--permission-mode`, `--sandbox`, `--allowedTools`, `--output-format` flags; colorized output; progress spinners.
- **SHOULD (v1.1):** TUI with themeable output, multi-session support, LSP integration for code context (Crush/OpenCode pattern).
- **NICE (later):** Shareable session links; web UI (`opencode pair` pattern); desktop app.

### Config
- **MUST (v1):** `~/.penguin/config.toml` (Codex-style profiles) + project `.penguin/penguin.toml`; precedence CLI flags → project config → user config → built-in defaults; `CODEX_HOME`-style `PENGUIN_HOME` env (`~/.penguin`).
- **SHOULD (v1.1):** Named profiles (`[profile.<name>]`) for model/tool/sandbox presets; model-provider config (DeepSeek, OpenAI, Anthropic, Ollama, OpenRouter).
- **NICE (later):** Managed/organization settings layer; settings signature/consent files.

### Headless / CI
- **MUST (v1):** `penguin -p "<prompt>"` non-interactive; `--allowedTools` allowlist; JSON output format (`stream-json`); exit codes; `--dangerously-skip-permissions` for containers (with root/sudo guard like Claude Code).
- **SHOULD (v1.1):** `dontAsk` mode for CI exact allowlists; `bypassPermissions` for isolated containers only.
- **NICE (later):** `oz`-style separate headless CLI binary; CI/CD integration examples.

### Installer
- **MUST (v1):** Single bundled standalone binary for Linux x64 (Node.js app bundled via pkg/NEXE or static binary); one-command `curl -fsSL <penguin-install.sh> \| bash` or standalone tarball; no Node.js required on the target machine; installs `penguin` on PATH.
- **SHOULD (v1.1):** `.deb` package for Ubuntu; Homebrew tap; `npm install -g @penguin/cli` (secondary).
- **NICE (later):** APT repository; Docker image; AppImage.

### Extras
- **MUST (v1):** Cost/token usage display per session (from API `usage`); `--doctor` self-check (API key, network, sandbox, Node version).
- **SHOULD (v1.1):** OpenTelemetry telemetry (Gemini CLI pattern) — logs/metrics/traces exportable; built-in eval/trajectory recording (SWE-bench style).
- **NICE (later):** Lint/test-after-edit (Aider); watch mode (file-comment driven); skills system (SKILL.md + scripts); output styles.

---

### 10 Killer Differentiators for Penguin

1. **Zero-dependency single-file Linux CLI** — bundled Node.js app as one standalone x64 binary; `curl | bash` one-command install; no Node/npm/Python/runtime required on the target Ubuntu machine. (Inspired by Goose/OpenCode standalone binaries; Penguin's differentiator is the Node/TS single-bundle for Linux.)
2. **Unified permission model** — Codex's three sandbox levels (`read-only`/`workspace-write`/`danger-full-access`) + Claude Code's six permission modes (`default`/`acceptEdits`/`plan`/`auto`/`dontAsk`/`bypass`) in one config, with protected/critical-path enforcement.
3. **DeepSeek-native, OpenAI/Anthropic-compatible** — first-class DeepSeek tool-calling via OpenAI-compatible endpoints plus Anthropic-compatible `base_url` (so Claude Code-style agents can use DeepSeek models); disk context caching to cut agent context cost ~10×.
4. **Git-native checkpoints + undo** — automatic checkpoint before every prompt, `/checkpoints` list, `/rewind` to restore state (Aider auto-commit + Cline shadow-git checkpoints).
5. **Repo-map context compression** — tree-sitter + PageRank repo map (Aider) keeps huge repos in-context; configurable weight multipliers.
6. **PreToolUse hooks with input mutation** — shell/HTTP hooks that can allow, deny, or rewrite tool input before execution (Claude Code hook model), configured per-project.
7. **MCP-first client** — stdio + HTTP/SSE MCP servers in `penguin.json`, `requiresUserInteraction` flags; optional `goose acp`-style backend mode so Penguin can serve other apps.
8. **Subagents + orchestrator** — `Task`-style subagents with isolated context + summary return; optional Orchestrator/Boomerang mode decomposing work into specialized sub-agents (Roo/Kilo).
9. **Headless CI by design** — `penguin -p` non-interactive with `--allowedTools` allowlist, JSON `stream-json` output, exit codes; `dontAsk` for CI; `--dangerously-skip-permissions` guarded against root/sudo.
10. **Built-in observability** — per-session token/cost display, `--doctor` self-check, optional OpenTelemetry logs/metrics/traces (Gemini CLI), and trajectory recording for eval/replay (OpenHands/SWE-agent).

---

### Key source URLs

- Claude Code permission modes: https://code.claude.com/docs/en/permission-modes
- Claude Code hooks: https://code.claude.com/docs/en/hooks
- Claude Code memory (CLAUDE.md): https://code.claude.com/docs/en/memory
- Claude Code checkpointing: https://code.claude.com/docs/en/checkpointing
- Claude Code headless -p: https://code.claude.com/docs/en/headless
- Claude Code sub-agents: https://code.claude.com/docs/en/sub-agents
- Claude Code MCP: https://code.claude.com/docs/en/mcp
- Claude Code skills guide: https://resources.anthropic.com/hubfs/The-Complete-Guide-to-Building-Skill-for-Claude.pdf
- Claude Code install: https://www.morphllm.com/install-claude-code
- Codex config reference: https://developers.openai.com/codex/config-reference
- Codex sandbox: https://developers.openai.com/codex/sandbox
- Codex exec: https://developers.openai.com/codex/exec
- Codex exec policy: https://developers.openai.com/codex/exec-policy
- Codex skills: https://developers.openai.com/codex/skills
- Codex AGENTS.md: https://developers.openai.com/codex/guides/agents-md
- Codex MCP: https://developers.openai.com/codex/mcp
- Codex config spec (secondary): https://raw.githubusercontent.com/jikig-ai/soleur/f4302a681b14c0bc47b312d6312a16b2c4098d63/knowledge-base/project/specs/external/codex.md
- Codex apply_patch (secondary): https://pkg.go.dev/github.com/viktordanov/uah@v1.16.0/internal/patch#FileDiff
- Gemini CLI tools: https://geminicli.com/docs/reference/tools/
- Gemini CLI telemetry: https://github.com/google-gemini/gemini-cli/blob/7cfb85f9512be2083075c153ea0585d2c1a5df42/docs/cli/telemetry.md
- Gemini CLI npm: https://www.npmjs.com/package/@google/gemini-cli/v/0.26.0-nightly.20260121.211d2c5fd
- Aider architect: https://aider.chat/2024/09/26/architect.html
- Aider repo map research (secondary): https://raw.githubusercontent.com/shenxingy/Clade/63dd14b4f769d31b438c1f210f7116dcfbc2a0a8/docs/research/2026-03-30-aider-research.md
- Aider install: https://aider.chat/
- OpenHands SDK getting started: https://docs.openhands.dev/sdk/getting-started.md
- OpenHands architecture research (secondary): https://raw.githubusercontent.com/shenxingy/Clade/33bba56feb707b2e6ac956b51e9fbd12500eadf7/docs/research/2026-03-30-openhands-architecture.md
- SWE-agent ACI: https://swe-agent.com/latest/background/aci/
- Goose README: https://raw.githubusercontent.com/block/goose/main/README.md
- Goose vs OpenCode (secondary): https://theaiagentindex.com/compare/opencode-vs-goose
- OpenCode docs: https://opencode.ai/docs/
- OpenCode TUI (secondary): https://www.cubic.dev/wikis/sst/opencode?page=terminal-ui
- Crush README: https://github.com/charmbracelet/crush/blob/759183839754ea54ac3b421206817cc0714cb0c8/README.md
- Cline review (secondary): https://github.com/EdwardAThomson/agent-reviews/blob/9da324206dd542abfce84f73026530297e5557eb/data/agents/cline.yml
- Roo/Kilo/Cline lessons (secondary): https://raw.githubusercontent.com/bobmatnyc/trusty-tools/refs/heads/main/docs/trusty-agents/research/other-harnesses-lessons.md
- Cursor best practices (secondary): https://github.com/jnMetaCode/ai-coding-guide/blob/main/cursor/README.en.md
- Kiro introducing: https://kiro.dev/blog/introducing-kiro/
- Warp agent mode (secondary): https://raw.githubusercontent.com/Ar9av/agent-manual/f6f9311ad710a88b04f5b62b49f0bef99fd400f3/tools/warp/README.md
- DeepSeek tool calls: https://api-docs.deepseek.com/guides/tool_calls/
- DeepSeek Anthropic API: https://api-docs.deepseek.com/guides/anthropic_api/
- DeepSeek context caching: https://api-docs.deepseek.com/news/news0802.md
- DeepSeek FIM: https://api-docs.deepseek.com/zh-cn/api/create-completion/
- Aider review (secondary): https://theaiagentindex.com/agents/aider

---

*End of report. No other files in the repo were modified.*
