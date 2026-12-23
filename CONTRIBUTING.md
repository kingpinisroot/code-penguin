# Contributing to Code Penguin

Thanks for helping. This guide covers setup, tests and conventions. [AGENTS.md](AGENTS.md) holds the full rules and the repository map, for people and coding agents alike. By taking part you agree to the [Code of Conduct](CODE_OF_CONDUCT.md).

**Found a security vulnerability?** Do not open an issue. Follow [SECURITY.md](SECURITY.md).

For a larger change, open an issue first so the approach can be agreed before you write the code.

## Prerequisites

- Linux amd64, Node.js 20+ and npm
- `python3`, `make` and `g++` for the terminal's native module
- Bubblewrap at `/usr/bin/bwrap` for the sandbox and its tests (on Debian and Ubuntu, `sudo apt install bubblewrap`)
- Optional: Node.js 22+ and Chromium, Brave or another Chromium-compatible browser for the desktop browser tests

The [README](README.md#development) lists what the Debian package build needs.

## Set up and run

```sh
npm ci
npm run build           # bundle into dist/
npm run watch           # rebuild on changes
npm start -- --help     # CLI
npm run desktop         # Electron app
```

`dist/` is generated. Edit the sources and rebuild.

## Tests

Tests use `node:test` and `node:assert/strict` in `*.test.mjs` files and mirror the source tree under `test/`. Add tests when behavior changes.

While you work, run only the relevant file:

```sh
npx tsx --test test/plugins/catalog-installer.test.mjs
```

Desktop workbench tests load the built server from `dist/`, so rebuild before running them directly. Browser tests are skipped unless `PENGUIN_TEST_BROWSER` is set. They are heavy: run the affected ones individually, one after another.

```sh
npm run build
PENGUIN_TEST_BROWSER=/usr/bin/brave-browser npx tsx --test --test-name-pattern='Plugins catalog filters' test/desktop/browser-catalog-plugins.test.mjs
```

Before you open a pull request, run these once with `PENGUIN_TEST_BROWSER` unset:

```sh
npm run typecheck
npm test -- --test-reporter=dot
```

`npm test` rebuilds first. Mention skipped tests in the pull request. If you changed what the npm package contains, also inspect:

```sh
npm pack --dry-run --ignore-scripts
```

## Code conventions

- Follow `.editorconfig`: two spaces, LF, UTF-8 and a final newline.
- Write strict TypeScript and ESM imports with `.js` suffixes. Use camelCase for names and PascalCase for types and classes, and match surrounding file names.
- Aim for modules of about 15–35 KB (300–700 lines) with one clear responsibility. Before adding a feature or route group to a file over 50 KB, extract a focused module. Keep existing exports through re-exports, and keep runtime imports free of cycles.
- Preserve permission checks, sandbox boundaries and configuration validation. Read the relevant `*_CONTRACT.md` in `src/desktop/` before changing shared behavior.
- Never put credentials in code, fixtures, logs or commits.

### TypeScript first

New application modules must be `.ts` or `.tsx`. Do not add `.js` or `.jsx` application files.

- Avoid `any`. Use explicit types, generics or `unknown`.
- Define shared contracts once and reuse them. Electron IPC interfaces must be fully typed.
- Migrate existing JavaScript in small, dedicated steps or when you substantially change a module. Keep large migrations out of small bug fixes.
- When you rename a file, update its imports, build entries and references.
- A migration keeps runtime behavior and public APIs, adds no unnecessary dependencies, and passes typecheck, build and regression tests.

JavaScript is still intended for:

- build scripts and tooling (`build.js`, `scripts/`)
- unbundled Electron entry points (`electron.mjs`, `electron/*.mjs`), with their IPC contracts typed in TypeScript; the preload is TypeScript (`src/electron/preload.ts`, built to `dist/electron/preload.cjs`)
- CLI launchers (`bin/`), test files (`test/**/*.test.mjs`) and the static landing page (`site/`)
- generated third-party files and explicitly documented runtime exceptions

## Commits and pull requests

- Use concise imperative subjects, such as `feat(desktop): add provider logos`.
- Keep unrelated edits separate. Review `git status --short` and the staged diff before you commit.
- Never commit `dist/` or `.local/`. `.local/` is ignored and meant for private notes. Files in `docs/` are public and ship in the npm package.
- Explain why the change is needed, link related issues and report the checks you ran.
- Add screenshots for visible desktop changes.

Contributions are released under the [MIT license](LICENSE).
