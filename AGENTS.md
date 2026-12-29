# Code Penguin contributor guide

## Repository map

- `src/core/` runs the agent loop. `src/runtime/` integrates Penguin, Codex, Claude Code, OpenCode and Antigravity. `src/llm/` handles model providers.
- `src/tools/`, `src/permissions/` and `src/sandbox/` govern tool execution. Preserve permission checks, sandbox boundaries and project configuration validation.
- `src/plugins/`, `src/skills/`, `src/mcp/` and `src/hooks/` implement extensions and integrations.
- `src/desktop/` contains the desktop UI and server. Check the relevant `*_CONTRACT.md` before changing shared behavior. Electron starts in `src/electron/main.ts`, bundled to `dist/electron/main.mjs`.
- Tests mirror the source tree under `test/`. CLI launchers live in `bin/`, defaults in `configs/` and packaging scripts in `scripts/`. Edit sources and rebuild generated files in `dist/`.

## Working documents

Keep public guides in `docs/`. The npm package includes that directory, even when a local document has never been committed. Keep durable API and UI contracts with the code that uses them. Check incoming links before moving existing documentation.

Use the ignored `.local/` directory at the repository root for private working material. Create subdirectories as needed.

| Directory | Contents |
| --- | --- |
| `.local/concepts/` | Product ideas and prototypes |
| `.local/research/` | Source notes and comparisons |
| `.local/reports/` | Analysis and review reports |
| `.local/audits/` | Audit findings and backlogs |
| `.local/handoffs/` | Temporary agent handoffs |
| `.local/planning/` | Draft plans and milestone notes |

Keep builds and tests independent of local files. Git does not back them up. Never put credentials in notes, logs, fixtures or commits. Use environment variables or the configured credential store.

## Collaboration

When delegation is requested, use the agreed roles when available.

- Astra coordinates work and owns frontend, architecture and integration.
- Opus handles complex backend implementation and can take over coordination.
- Particle-1 (free) handles analysis, tests, long logs and reviews, with Muse Ember 1.1 as fallback.
- INTELLECT-4 (free) and Nemotron 3 Ultra (free) handle deep research and source-grounded synthesis.
- Mistral 5 Flash is the security reviewer, for changes to permissions, the sandbox, credentials and other trust boundaries.
- DeepSeek Flash handles small fixes and checks selectively because usage is billed.
- Muse Ember 1.1 takes bounded, high-volume steps after a stronger model has fixed the plan: filtering long logs and diffs, repetitive edits across files, build and test loops. Run it on low reasoning effort, give it the sources it needs and verify its output. Usage is billed.

### Shared work and handoffs

- Agree on file ownership and scope before editing shared files.
- Coordinate parallel work to avoid overlapping changes.
- Hand off modified files, implementation decisions, test results and known limitations.
- Independently verify contributed changes before integration.

## Implementation conventions

Follow `.editorconfig` with two spaces, LF, UTF-8 and a final newline. Use strict TypeScript, ESM imports with `.js` suffixes, descriptive camelCase names and PascalCase types and classes. Match surrounding file names.

- Keep source modules around 15–35 KB (~300–700 lines) with one clear responsibility. Do not add new features or route groups to files over 50 KB without extracting a focused module first. Keep existing exports via re-exports when splitting, and keep the runtime import graph acyclic.
- For model logos, update the SVG symbols in `src/desktop/partials/icons.svg` (bundled into `dist/desktop/index.html`) and family matching in `src/desktop/runtime-picker-ui.ts`. Prefer the model family over its hosting provider. Check fallback behavior and light and dark themes.
- For catalog plugins, verify the upstream manifest, install path, supported components, author and license. Update `src/plugins/catalog.ts`, add safe SVGs under `src/desktop/plugin-logos/` and register them in both `build.js` and `src/desktop/server.ts`. Check catalog filters and installation metadata.

## TypeScript-First Development Policy

TypeScript is the mandatory language for all new application code. New `src/desktop/` renderer modules written in `.ts` are bundled by `esbuild` and checked by `npm run typecheck` (`src/**/*.ts`), using ESM `.js` import specifiers.

Rules:
- All new application modules must use `.ts` or `.tsx`.
- Never introduce new `.js` or `.jsx` application source files.
- Existing JavaScript modules must be migrated incrementally in dedicated migration slices or when substantially touching a module (avoid unrelated large migrations during small bugfixes).
- Do not rename files without updating imports, build entries and references.
- Maintain strict type safety.
- Avoid `any`; use explicit types, generics or `unknown`.
- Shared contracts must be centrally defined and reused.
- Electron IPC interfaces must be fully typed.
- Preserve existing runtime behavior and public APIs.
- No architectural rewrites as part of routine migrations.
- Every migration must pass typecheck, build and regression tests.

Exceptions:
- Build scripts and tooling where JavaScript is intentionally required (`build.js`, `scripts/`).
- CLI launcher shims (`bin/`), `node:test` test files and helpers (`test/**/*.mjs`), and the zero-build static landing page (`site/`).
- Third-party generated files.
- Explicitly documented runtime-specific exceptions.

TypeScript migration must never introduce unnecessary runtime or dependency changes.

## Build and verification

Use Node.js 20+ and `npm ci` for locked dependencies. Run `npm run build` to bundle or `npm run watch` during development. Launch with `npm start -- --help` or `npm run desktop`. See the README for Debian prerequisites before `npm run package:deb`.

Use `node:test` and `node:assert/strict` in focused `*.test.mjs` files. Add tests for behavior changes. During iteration, run only relevant tests, for example `npx tsx --test test/plugins/catalog-installer.test.mjs`.

Desktop workbench tests import the built server from `dist/`. Rebuild after source changes before running them directly. Use Node.js 22+ and a Chromium-compatible executable. On resource-constrained machines, run affected browser tests individually. For example, with Brave installed on Linux, run

```sh
npm run build
PENGUIN_TEST_BROWSER=/usr/bin/brave-browser npx tsx --test --test-name-pattern='Plugins catalog filters' test/desktop/browser-catalog-plugins.test.mjs
```

Before finishing, run `npm run typecheck` and `npm test -- --test-reporter=dot` once. The test script rebuilds first. Leave `PENGUIN_TEST_BROWSER` unset for the routine suite and report skipped tests separately. Reserve full browser runs for release verification. When changing package contents, inspect `npm pack --dry-run --ignore-scripts`.

## Commits and pull requests

Review `git status --short` and the staged diff. Include required assets and keep unrelated edits separate. Use concise imperative subjects such as `feat(desktop): add provider logos`. Explain the motivation, link relevant issues and report checks in the PR. Include screenshots for visible desktop changes.
