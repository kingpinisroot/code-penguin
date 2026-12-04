# Penguin

**Penguin** is an installable agent harness CLI for Linux Ubuntu x64 (Node >= 20)
that combines the best features of modern agent harnesses (Claude Code, Codex CLI,
Gemini CLI, Aider, OpenHands, Goose, opencode) into one product:
provider-agnostic agent loop, permission system, sandbox modes, sessions,
memory files, hooks, MCP, subagents, plan mode, and headless CI mode.

## Quick start (development)

```bash
npm install
npm run build
node bin/penguin.js --version
npm test
```

Docs: `docs/DESIGN.md` (design spec), `docs/ARCHITECTURE.md` (module map).
Status: v0.1.0 scaffold - implementation in progress.
