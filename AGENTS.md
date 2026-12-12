# Repository Guidelines

## Project Structure & Module Organization

`src/` contains the TypeScript implementation: `core/` runs the agent loop, `llm/` handles providers, `tools/` implements tools, and `desktop/` contains the desktop interface. Related tests live under `test/` in matching directories. CLI launchers are in `bin/`, default configuration in `configs/`, documentation in `docs/`, and packaging scripts in `scripts/`. The build writes generated files to `dist/`; edit source files instead.

## Build, Test, and Development Commands

- `npm ci` installs the locked development dependencies. Node.js 20 or newer is required.
- `npm run build` bundles the application; `npm run watch` rebuilds on changes.
- `npm test` builds first and runs the full test suite.
- `npm run typecheck` checks TypeScript without emitting files.
- `npm start -- --help` runs the CLI; `npm run desktop` launches Electron.
- `npm run package:deb` builds a Debian package; see the README for its additional requirements.

## Coding Style & Naming Conventions

Follow `.editorconfig`: two spaces, LF line endings, UTF-8, and a final newline. TypeScript uses strict checking and ESM imports; follow the existing `.js` import suffix convention in source files. Use descriptive camelCase for functions and variables, PascalCase for types and classes, and match the surrounding file naming. No dedicated lint or formatting script is configured.

## Testing Guidelines

Tests use Node's `node:test` and `node:assert/strict`, executed through `tsx`. Name files `*.test.mjs` and place them alongside the relevant area under `test/`, for example `test/permissions/engine.test.mjs`. Add focused tests for behavior changes. During iteration, run only the targeted test file(s) (`npx tsx --test test/.../*.test.mjs`) to save time and output tokens; run `npm run typecheck` and `npm test -- --test-reporter=dot` once before finishing to verify the full suite cleanly without noisy logs. No coverage threshold is configured.

## Commit & Pull Request Guidelines

Recent commits use scoped conventional subjects such as `feat(sandbox): unify process execution policy` and `fix(runtime): cancel lifecycle hooks with the active run`. Keep subjects concise and imperative. For pull requests, explain the change and its motivation, link relevant issues, and report checks run; include screenshots for visible desktop changes.

## Security & Configuration

Keep credentials out of commits and configuration files; use environment variables for secrets. Preserve permission checks, sandbox boundaries, and validation when changing tool execution or project configuration.
