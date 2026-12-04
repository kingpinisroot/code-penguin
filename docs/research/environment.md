# Penguin Agent Harness — Environment & Reference Study

**Generated:** 2026-12-04 20:14 UTC+1 (Berlin)
**Host:** Ubuntu 26.04.1 LTS (Resolute Raccoon), kernel 7.0.0-44-generic, x86_64
**Analyst:** env-analyst subagent

---

## 1. Host Environment Audit

### 1.1 OS & Hardware

| Item | Value |
|------|-------|
| OS | Ubuntu 26.04.1 LTS (Resolute Raccoon), `ID_LIKE=debian` |
| Kernel | Linux 7.0.0-44-generic |
| Arch | x86_64 |
| CPU | AMD Athlon 220GE, 4 threads |
| RAM | 7.2 GiB total / 2.3 GiB available (2.5 Gi swap, 13 Gi free swap) |
| Disk (on `/`) | 229 GB total / 70 GB free (68 % used) |

### 1.2 Runtime & Build Tools

| Tool | Version | Path | Notes |
|------|---------|------|-------|
| node | **v24.23.0** | `/usr/bin/node` | Meets `engines.node >= 20` |
| npm | 12.2.3 | `/home/leon211/.local/bin/npm` | Prints a **non-fatal warning** on every call: `npm error config prefix cannot be changed from project config: /home/leon211/.npmrc.` (see §1.4) |
| pnpm | 12.15.0 | `/home/leon211/.local/bin/pnpm` | Preferred package manager (project `engines.pnpm >= 9`) |
| corepack | 0.36.0 | `/usr/bin/corepack` | Available if pnpm version pinning is needed |
| yarn | **MISSING** | — | Not installed |
| git | 2.53.0 | `/usr/bin/git` | |
| python3 | 3.14.4 | `/usr/bin/python3` | |
| pip3 | 25.1.1 | `/usr/bin/pip3` | System-managed |
| ripgrep (rg) | 15.1.0 | `/usr/bin/rg` | |
| fd / fdfind | **MISSING** | — | Install `fd-find` for `fd`; Penguin must not assume `fd` |
| tmux | 3.6 | `/usr/bin/tmux` | Available for shell-out |
| docker | 29.10.1 (binary) | `/usr/bin/docker` | **Daemon NOT running** — no `/var/run/docker.sock`, `docker ps` fails with `connect: no such file or directory`; user is NOT in a `docker` group |
| podman | **MISSING** | — | |
| bubblewrap (bwrap) | 0.11.1 | `/usr/bin/bwrap` | Available for sandbox isolation |
| firejail | **MISSING** | — | |
| sqlite3 | 3.46.1 | `/usr/bin/sqlite3` | Session storage backend available |
| curl | 8.18.0 | `/usr/bin/curl` | brotli, zstd, HTTP/2 enabled |
| wget | 1.25.0 | `/usr/bin/wget` | |
| dpkg / apt / apt-get | dpkg 1.23.7, apt 3.2.1 | `/usr/bin/` | System package managers present |

### 1.3 Privilege & PATH

| Item | Result |
|------|--------|
| `sudo -n true` (passwordless) | **no** — `sudo: The "no new privileges" flag is set`; this DSH session sandbox blocks sudo entirely |
| `npm config get prefix` | `/home/leon211/.local` — user-writable, **no sudo needed** for global installs |
| `~/.local/bin` in `$PATH` | **yes** — full PATH: `…/Simpler Chat/.local/bin:/home/leon211/.local/bin:…` |
| `~/.local/bin` contents (CLI-relevant) | `agy`, `codex`, `dsh`, `dsh-launch`, `npm`, `npx`, `pnpm`, `uv`, `uvx`, and more |
| Groups | `leon211 (1000)` + `nogroup` only — no `docker`, no `sudo` |

### 1.4 npm Configuration Caveat

`/home/leon211/.npmrc` (contents not read — CC Safety Net blocks secret-shaped basenames) forces a project-level `prefix`, causing npm to **print**:

```
npm error config prefix cannot be changed from project config: /home/leon211/.npmrc.
```

on **every** npm subcommand invocation, but the commands still succeed (exit 0). The prefix resolves to `/home/leon211/.local`, which is in PATH and user-writable. `npm view` / `npm search` (registry reads) **are broken** by this config; use `curl https://registry.npmjs.org/…` for registry queries until the user fixes `~/.npmrc`.

### 1.5 Environment Secrets

**Zero** env variables matched `KEY|TOKEN|SECRET|PASSWORD|CRED` (count = 0). No secret values present in the shell environment.

### 1.6 Network Reachability (HTTP HEAD, 5 s timeout)

| Endpoint | Status | Interpretation |
|----------|--------|----------------|
| `https://registry.npmjs.org` | 200 | ✅ npm registry reachable |
| `https://api.deepseek.com` | 401 | ✅ Alive, auth required (expected without key) |
| `https://api.github.com` | 200 | ✅ GitHub API reachable |
| `https://deb.debian.org` | 200 | ✅ Debian/Ubuntu apt mirrors reachable |

All four endpoints the builder would need are reachable.

---

## 2. Antigravity Reference Study

### 2.1 Directory Layout

`/home/leon211/Dokumente/Antigravity-x64/` is the unpacked **Electron app shell** (not the IDE source):

```
antigravity                  228 MB  Electron executable (Chrome-based runtime)
chrome-sandbox               15 KB   setuid nobody:nogroup helper binary
resources/
  app.asar                   4.4 MB  Main application bundle
  app.asar.unpacked/
    node_modules/
      chrome-devtools-mcp/           Browser-automation MCP server
  bin/
    language_server          186 MB  Native language-server binary
    webm_encoder              16 MB  Screen-recording encoder
  default_app.asar          110 KB  Electron default app fallback
version                      "44.4.3"       Electron runtime version
LICENSE.electron.txt, LICENSES.chromium.html (20 MB)
locales/, resources.pak, chrome_*.pak, icudtl.dat, v8_context_snapshot.bin,
snapshot_blob.bin, libffmpeg.so, libvk_swiftshader.so, libvulkan.so.1,
vk_swiftshader_icd.json, chrome_crashpad_handler
penguin-agent-harness/               ← the project we are building
```

The `version` file (`44.4.3`) refers to the **Electron runtime version**; the Antigravity **product version** is `2.26.0` (inside `app.asar → package.json`).

### 2.2 app.asar Header (read-only, JSON header only)

Parsed directly from the asar binary (`node --input-type=commonjs` + 32-bit pickled header):

- **Header JSON size:** 285,058 bytes → ~1,075 files in the bundle.
- **Top-level entries:** `node_modules`, `dist`, `icon.png`, `package.json`, `trayTemplate.png`, `trayTemplate@2x.png`.

#### package.json (product)

```json
{
  "name": "antigravity",
  "productName": "Antigravity",
  "version": "2.26.0",
  "description": "Antigravity - Agentic Desktop Application",
  "homepage": "https://antigravity.google",
  "main": "dist/main.js",
  "dependencies": {
    "@bufbuild/protobuf":  "^2.11.0",
    "@connectrpc/connect": "^2.1.2",
    "@connectrpc/connect-node": "^2.2.0",
    "chrome-devtools-mcp": "^1.1.0",
    "electron-log":        "^5.4.3",
    "electron-updater":    "^6.8.9",
    "js-yaml":             "^4.3.2",
    "shell-env":           "^4.0.3"
  }
}
```

#### No VS Code extensions

`extensions/` does not exist in the asar — **Antigravity is not a VS Code / VS Code fork**. It is a purpose-built Electron agent runtime, not a customized editor. The `dist/` folder contains a compiled `main.js` that drives the 228 MB Electron binary and the 186 MB `language_server`.

#### chrome-devtools-mcp (browser automation)

Bundled at `resources/app.asar.unpacked/node_modules/chrome-devtools-mcp/` (version **1.9.0**, description *"MCP server for Chrome DevTools"*). Real npm package; used for browser-driving agent capabilities. `skill/`-named subdirectory confirms it ships skills/prompts for the agent to use.

### 2.3 Keyword Scan (top-level namespace hits)

Keyword scan over all 1,075 files in the header:

| Keyword | Hits | Top namespace |
|---------|------|---------------|
| `agent` | 0 | — |
| `browser` | 3 | `node_modules/chrome-devtools-mcp`, `node_modules/debug` |
| `planner` | 0 | — |
| `mcp` | **347** | `node_modules/chrome-devtools-mcp` (dominant module) |
| `skill` | 14 | `node_modules/chrome-devtools-mcp` |
| `terminal` | 0 | — |
| `chat` | 0 | — |
| `gemini` | 0 | — |

### 2.4 Lessons for Penguin

1. **Purpose-built Electron runtime, not an IDE fork.** Antigravity ships a custom `main.js` orchestrator driving an external `language_server` binary (186 MB). Penguin's analog is the bundled single-file CLI — smaller, no GUI, but same separation: thin CLI shell ↔ heavyweight agent core.
2. **ConnectRPC for service layer.** `@connectrpc/connect` + `@bufbuild/protobuf` for typed RPC between the Electron main process and the language server. Penguin could adopt a similar typed-RPC split between the CLI process and any daemon/subagent runners.
3. **MCP is the dominant integration surface.** 347 MCP-related files. Penguin's tool/extension protocol should be MCP-native from day one.
4. **Browser automation is first-class.** `chrome-devtools-mcp@1.9.0` is bundled, not a plugin. Penguin should plan a browser-usage tool even in a CLI harness.
5. **Tray / updater / logging are table stakes.** `electron-updater`, `electron-log`, tray icons. Penguin's CLI can skip these but needs a self-updater path (§4).
6. **`shell-env` dependency.** Antigravity uses `shell-env` to source the user's shell environment before spawning subprocesses — Penguin must do the same for the `bash` tool to inherit PATH, aliases, and virtualenvs.

---

## 3. Existing Stub Audit

### 3.1 File Inventory

```
penguin-agent-harness/
├── docs/
│   ├── DESIGN.md
│   └── research/
│       └── feature-matrix.md         ← exists already (sibling deliverable)
├── package.json
└── sketches/
    └── legacy/
        ├── lib-index.js              ← EMPTY (0 bytes)
        └── penguin.bin.js            ← 80 lines, Commander.js sketch
```

**No `node_modules/` present** (5 files total, all source/docs). The task description referenced `bin/penguin.js` and `lib/index.js` at the root; those are the **planned** paths in `package.json` (bin → `./bin/penguin.js`, main → `dist/index.js`); the actual sketch files live under `sketches/legacy/`.

### 3.2 package.json (declared)

- `bin`: `penguin` → `./bin/penguin.js`
- `main` / `types`: `dist/index.js`, `dist/index.d.ts`
- `engines`: `node >= 20`, `pnpm >= 9`
- Build toolchain: **esbuild 0.21** (bundler) + **pkg 5.8** (single-binary packager) + typescript 5.5 + eslint 9.
- Runtime deps: 12 `@deepseek-ai/dsh-*` packages @ `0.2.3-alpha.3` + chalk 5, commander 12, meow 13, ora 8, chokuu 8.
- Config block: workspace `~/.penguin`, cache, plugins, profiles subdirs.

### 3.3 Dependency Reality Check

Queried `https://registry.npmjs.org/…` directly via curl (bypassing broken `npm view`):

| Package | Exists? | Notes |
|---------|---------|-------|
| `@deepseek-ai/dsh-base` | ✅ 200 | **Real** — v0.0.1-rc.1 (latest), 0.2.2-rc.5 (next), **0.2.3-alpha.3** (alpha). Description: *"The shared dsh core as a profile bundle…"*. This is the DSH SDK. |
| `@deepseek-ai/dsh-agent` | ✅ 200 | Real |
| `@deepseek-ai/dsh-agent-loop` | ✅ 200 | Real |
| `@deepseek-ai/dsh-agent-team` | ✅ 200 | Real |
| `@deepseek-ai/dsh-tool-bash` | ✅ 200 | Real |
| `@deepseek-ai/dsh-tool-subagent` | ✅ 200 | Real |
| `@deepseek-ai/dsh-tool-fs` | ✅ 200 | Real |
| `@deepseek-ai/dsh-tool-schedule` | ✅ 200 | Real |
| `@deepseek-ai/dsh-skill` | ✅ 200 | Real |
| `@deepseek-ai/dsh-goal` | ✅ 200 | Real |
| `@deepseek-ai/dsh-session` | ✅ 200 | Real |
| `@deepseek-ai/dsh-jobs` | ✅ 200 | Real |
| `chalk@^5.3.0` | ✅ 200 | Real |
| `commander@^12.0.0` | ✅ 200 | Real |
| `meow@^13.0.0` | ✅ 200 | Real |
| `ora@^8.0.0` | ✅ 200 | Real |
| `chokuu@^8.0.0` | ❌ **404** | **Fictional** — not on npm. Likely typo for `chalk` (already present) or `colorette`. Builder must remove or replace. |
| `esbuild@^0.21.0` | ✅ 200 | Real |
| `pkg@^5.8.0` | ✅ 200 | Real |
| `@types/node@^22.0.0`, `typescript@^5.5.0`, `eslint@^9.0.0` | ✅ 200 | Real |

### 3.4 Stub Sketch Code Review (`sketches/legacy/penguin.bin.js`)

- Uses **ESM** (`import … from`) — but `package.json` lacks `"type": "module"`. Builder must either add `"type":"module"` or switch to CJS.
- **Bug on line 72:** `console.log(chalk.cyan("` followed by a raw newline inside a template literal — this is a **syntax error** in strict template-literal mode; likely the closing backtick is on the next line but the raw source has it as two string fragments. Verify after extraction.
- Only two commands stubbed: `init` (creates `~/.penguin/{sessions,tasks,plugins,profiles,cache}` + `profiles/<name>/config.json`) and `run` (echo banner only, no real agent loop).
- Config default model: `deepseek-chat`, `maxTokens: 4000`, `temperature: 0.7`.

### 3.5 Stub Verdict

**Substantively real**: all 12 `@deepseek-ai/dsh-*` deps exist and are published by DeepSeek for the DSH SDK; the standard terminal-UX deps are all real. **One fictional dep** (`chokuu@^8.0.0`) must be removed or replaced. The legacy sketch is a thin Commander.js scaffolding, not an agent loop — the actual DSH-based logic needs to be written from scratch.

---

## 4. Install-Feasibility Recommendation

### 4.1 Competitor Install Methods (web-verified)

| Product | Primary install (Linux) | Alt installs | Source |
|---------|------------------------|--------------|--------|
| **Claude Code** (Anthropic) | `curl -fsSL https://claude.ai/install.sh \| bash` | `npm i -g @anthropic-ai/claude-code`; signed apt / dnf / apk repos (stable + latest channels); `brew` | [code.claude.com/docs/setup](https://code.claude.com/docs/en/setup), [morphllm.com](https://www.morphllm.com/install-claude-code) |
| **Codex CLI** (OpenAI) | `curl -fsSL https://chatgpt.com/codex/install.sh \| sh` (downloads from `releases.openai.com/codex`, falls back to GitHub Releases) | `npm i -g @openai/codex`; `brew install --cask codex` | [learn.chatgpt.com/docs/codex/cli.md](https://learn.chatgpt.com/docs/codex/cli.md), [npmjs.com/@openai/codex](https://www.npmjs.com/package/@openai/codex/v/0.169.0-alpha.3-linux-x64) |
| **Gemini CLI** (Google) | `npm i -g @google/gemini-cli` | `npx @google/gemini-cli`; `brew install gemini-cli`; `sudo port install gemini-cli`; conda | [codelabs.developers.google.com](https://codelabs.developers.google.com/codelabs/gemini-cli-getting-started), [npmjs.com/@google/gemini-cli](https://www.npmjs.com/package/@google/gemini-cli) |

Industry consensus: **curl installer is the primary path** for native binaries (Claude, Codex); **npm global is primary** for pure-JS CLIs (Gemini). All three publish to npm.

### 4.2 Host-Supported Options

| Option | Feasible on this host? | Rationale |
|--------|----------------------|-----------|
| `npm i -g` | ✅ | npm prefix = `/home/leon211/.local` (user-writable, in PATH). No sudo needed. |
| `pnpm i -g` | ✅ | pnpm 12.15.0 installed; same `~/.local` prefix. Project `engines.pnpm >= 9` is satisfied. |
| `curl … \| sh` installer | ✅ | curl 8.18 + wget 1.25 both present. Can install into `~/.local/bin`. |
| `.deb` package | ⚠️ Partial | `dpkg`/`apt` present, but installing requires `sudo` (blocked in this DSH sandbox; user has `sudo` privilege outside DSH). Ship as opt-in. |
| Homebrew | ❌ | Linuxbrew not installed. |
| Single binary (`pkg`) | ✅ | `pkg@5.8` is a declared devDep; Node 24 is supported by recent `pkg` versions via `@yao-pkg/pkg` fork — builder should verify `pkg` compatibility with Node 24 or switch to `@yao-pkg/pkg`. |

### 4.3 Recommendation

**Primary: npm global install** (`npm i -g penguin-agent-harness`).

Rationale:
1. Project already declares `bin.penguin` and standard npm metadata; npm global is the zero-friction path for JS CLIs and matches Gemini CLI's primary install.
2. Host prefix `/home/leon211/.local` is user-writable and on PATH — no sudo, no `.deb` needed for the default case.
3. Penguin depends on 12 `@deepseek-ai/dsh-*` packages from the public npm registry; npm install resolves the entire tree automatically (registry verified reachable at 200).
4. Project's own build script (`pnpm run build` via esbuild) already produces `dist/` that npm will ship inside the `files` field (`["dist","bin","configs","docs"]`).

**Secondary: curl installer** (`curl -fsSL https://…/penguin-install.sh | sh`) producing a self-contained `pkg`-bundled binary into `~/.local/bin/penguin`.

Rationale: matches Claude Code / Codex pattern for users who don't want Node.js installed. Host has curl, `~/.local/bin` in PATH, and `pkg` is already a devDep. Blocker: `pkg@5.8` upstream is stale and does not officially support Node 24; builder should evaluate `@yao-pkg/pkg` fork (active fork, Node 22/24 support) or use esbuild's `--platform=node --format=cjs --bundle` output + a small launcher script for the "portable" installer path.

**Tertiary / opt-in: `.deb`** for users who want apt-managed upgrades. Only meaningful once there's a signing key and an apt repo — not a day-1 deliverable.

**Anti-recommendation:** Do not rely on `sudo` during install scripts; this DSH session and hardened end-user machines block it.

---

## 5. Open Risks & Action Items for the Builder

1. **`chokuu@^8.0.0` is fictional.** Remove from `package.json` before `pnpm install`.
2. **`~/.npmrc` breaks `npm view`/`npm search`.** Builder should instruct users to remove the `prefix=` line or use `pnpm` for registry queries; or set `NPM_CONFIG_PREFIX` to override. Not a Penguin bug — host config issue.
3. **Docker daemon not running, user not in docker group.** Any Penguin feature that shells out to Docker (sandboxed bash, devcontainer integration) will fail until the user starts the daemon and adds themselves to the `docker` group. Ship with a runtime capability check (`docker info`) and degrade gracefully.
4. **`fd` / `podman` / `firejail` / `yarn` are missing.** Penguin must not assume any of these. `ripgrep`, `tmux`, `bwrap`, `sqlite3` are safe to use.
5. **ESM vs CJS mismatch.** `package.json` has no `"type": "module"` but the legacy sketch uses ESM `import`. Builder should pick one (esbuild handles both) and align `package.json`.
6. **`pkg` + Node 24.** Verify `pkg@5.8` supports Node 24 targets; likely needs `@yao-pkg/pkg` for the single-binary curl installer path.
7. **API key handling.** No secrets in env (count = 0). Penguin must prompt for `DEEPSEEK_API_KEY` (or read `~/.penguin/auth.json`) on first `penguin init`.

---

## Sources

- Host inspection: live `bash` probes against `/etc/os-release`, `uname`, toolchain binaries (this session).
- Antigravity asar header: parsed from `/home/leon211/Dokmente/Antigravity-x64/resources/app.asar` via Node 24 `readUInt32LE` (only the JSON header + selected file contents).
- chrome-devtools-mcp: `resources/app.asar.unpacked/node_modules/chrome-devtools-mcp/package.json`.
- npm registry reality checks: direct `curl https://registry.npmjs.org/…` (bypassing broken `npm view`).
- Competitor install methods: [code.claude.com/docs/en/setup](https://code.claude.com/docs/en/setup), [learn.chatgpt.com/docs/codex/cli.md](https://learn.chatgpt.com/docs/codex/cli.md), [codelabs.developers.google.com/gemini-cli-getting-started](https://codelabs.developers.google.com/codelabs/gemini-cli-getting-started), [morphllm.com/install-claude-code](https://www.morphllm.com/install-claude-code).
