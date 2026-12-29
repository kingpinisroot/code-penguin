# Installing Code Penguin

Code Penguin's CLI is a single dependency-free Node.js bundle. The desktop app
is a separate Ubuntu amd64 package (see [Desktop package](#desktop-package)).
The CLI installer is offline-friendly: it builds and packs the local checkout and
installs the result into a user-owned prefix. It never uses `sudo` or changes
your global npm configuration. The default prefix is user-owned; if you choose
a custom system prefix, that is your responsibility.

## What each installation contains

| | Debian package | npm or `install.sh` |
| --- | --- | --- |
| Desktop app in its own window | Yes | No. `penguin-desktop` opens a preview in your browser, and its settings are read-only |
| Terminal, embedded browser and voice input in the app | Yes | No |
| Terminal UI | Yes, as `code-penguin-tui` | No |
| `penguin` command | Bundled, but not on `PATH` | Yes |

You can install both. They share the chats and projects in `~/.penguin`.

## Supported platform

- Linux x86_64 (Ubuntu and compatible distributions)
- Node.js >= 20 and the npm version bundled with it for the CLI. Building the
  [desktop package](#desktop-package) needs Node.js >= 22.12 and Bun >= 1.4.5.
- No root privileges for the CLI installer
- Git 2.38 or newer for protected modes and Penguin's Git operations. Ubuntu
  22.04 ships Git 2.34.1. Install a newer Git in `~/.local/bin`, `~/bin`
  or `/usr/local/bin` and put that directory before `/usr/bin` on `PATH`.
  Use a regular executable and a real directory. Run `penguin doctor` to
  verify the selected path. See [host Git selection](SANDBOX.md).
- Distribution Bubblewrap for protected shell execution. See the [sandbox guide](SANDBOX.md).

The installer checks the platform, architecture, Node.js version and npm
presence before doing any work.

## Local install from a checkout

```sh
cd penguin-agent-harness
./install.sh
```

The installer:

1. Verifies `package.json`, the `penguin` bin entry and the build inputs.
2. Runs `npm run build` unless a prebuilt release is detected or
   `PENGUIN_SKIP_BUILD=1` is set.
3. Runs `npm pack` into a temporary directory.
4. Runs `npm install -g --prefix "$PREFIX"` with `--offline` and a temporary
   npm cache.

The default prefix is `$HOME/.local`, so the launcher is installed at
`$HOME/.local/bin/penguin` and the package at
`$HOME/.local/lib/node_modules/penguin-agent-harness`.

### Custom prefix

```sh
PENGUIN_PREFIX="$HOME/penguin" ./install.sh
```

The prefix must be writable by your user. Relative prefixes are resolved
against the current directory. A prefix of `/` or one containing `..` path
components is refused. Do not run the installer with `sudo`; choose a
user-writable prefix instead.

### Skip the build

If `dist/penguin.mjs` is already built (for example from a release tarball):

```sh
PENGUIN_SKIP_BUILD=1 ./install.sh
```

If `dist/penguin.mjs` is missing, run `npm ci` once in the checkout and let
the installer build it.

## PATH setup

When `$HOME/.local/bin` is not on `PATH`, the installer prints a hint. Add the
line to your shell profile (`~/.bashrc`, `~/.zshrc`, ...) yourself:

```sh
export PATH="$HOME/.local/bin:$PATH"
```

Open a new shell, or source the profile, then verify:

```sh
penguin --version
penguin doctor
```

Expected version output:

```text
penguin version 0.6.1
```

`penguin doctor` prints the environment report. It exits with status 1 only when
a required check fails; optional warnings (for example an optional tool or an
unconfigured API key) do not invalidate the installation.

## Desktop package

For published versions, download the amd64 Debian package and `SHA256SUMS`
from the same [GitHub release](https://github.com/kingpinisroot/code-penguin/releases/latest).
In the download directory, run `sha256sum --check --ignore-missing SHA256SUMS` before installing
the matching file with `sudo apt install ./code-penguin-desktop_<version>_amd64.deb`.

For maintainers, pushing a tag such as `v0.6.1` that matches the version in
`package.json` starts the release workflow. It typechecks, tests the app and the
terminal UI, builds the package, starts the app from it once
(`scripts/smoke-deb.sh`) and publishes it with checksums and generated notes.
Ordinary branch pushes do not publish releases.

The Debian package bundles Electron, the CLI and the terminal UI. Building it
needs Node.js 22.12 or newer and Bun 1.4.5 or newer:

```sh
npm ci
npm run package:deb
sudo apt install ./dist/packages/code-penguin-desktop_<version>_amd64.deb
```

Open **Code Penguin** from Applications. The package also provides
`code-penguin-tui`, which needs Node.js 20+ and Bun 1.4.5+ on `PATH`. Remove the
package with `sudo apt remove code-penguin-desktop`; [your data](#updating) is
kept.

## npm global route

This installs the same files as `install.sh`: the CLI and the `penguin-desktop`
browser preview, without Electron, Terminal, voice input or the terminal UI. For
those, install the [desktop package](#desktop-package).

If the package is available from your npm registry:

```sh
npm install -g penguin-agent-harness
```

For a fully offline installation from a checkout, pack it first and install the
tarball into the same prefix the installer uses:

```sh
npm pack
npm install -g --prefix "$HOME/.local" ./penguin-agent-harness-<version>.tgz
```

npm's own global install has no dependencies to download; add `--offline` if
you want npm to refuse any network access:

```sh
npm install -g --prefix "$HOME/.local" --offline \
  ./penguin-agent-harness-<version>.tgz
```

Check npm's effective global prefix with `npm prefix -g` if you install without
`--prefix`; uninstall from that same prefix.

## Release tarball route

This tarball carries the CLI to a machine without network access. GitHub releases
do not include it; build it from a local checkout:

```sh
./scripts/build-release.sh
```

This produces:

```text
dist/release/code-penguin-<version>-linux-x64.tar.gz
dist/release/SHA256SUMS
```

The tarball contains the package files at its root plus `install.sh`,
`uninstall.sh` and `docs/INSTALL.md`; it has no `node_modules` and needs no
network access. To install it on another Linux x86_64 machine:

```sh
cd dist/release
sha256sum -c SHA256SUMS
tar -xzf code-penguin-<version>-linux-x64.tar.gz
cd code-penguin-<version>-linux-x64
PENGUIN_SKIP_BUILD=1 ./install.sh
```

Pass `PENGUIN_PREFIX=...` to choose a different install location.

## Updating

Code Penguin does not look for updates itself. New versions are listed on the
[releases page](https://github.com/kingpinisroot/code-penguin/releases) and in the
[changelog](../CHANGELOG.md).

- **Debian package:** quit Code Penguin, also from the tray. Download the new
  package, check it as described under [Desktop package](#desktop-package) and
  install it over the old one with
  `sudo apt install ./code-penguin-desktop_<version>_amd64.deb`.
- **`install.sh`:** run `git pull`, `npm ci` and `./install.sh` in the checkout, with
  the same `PENGUIN_PREFIX` as before.
- **npm:** run `npm install -g penguin-agent-harness@latest`, or install the new
  tarball into the same prefix.

Updating and uninstalling keep your data. Chats, projects, trusted folders and CLI
settings are in `~/.penguin` (or `PENGUIN_HOME`). The desktop app keeps its
providers, encrypted keys and preferences in `~/.config/Code Penguin`.

## Uninstall

```sh
./uninstall.sh
```

Or, for a custom prefix:

```sh
PENGUIN_PREFIX="$HOME/penguin" ./uninstall.sh
```

Only these paths are removed:

- `<prefix>/bin/penguin`
- `<prefix>/bin/code-penguin` and `<prefix>/bin/penguin-desktop` (only when they
  are links to the package)
- `<prefix>/lib/node_modules/penguin-agent-harness`
- `<prefix>/lib64/node_modules/penguin-agent-harness` (only if present)

The script refuses an empty prefix or `/`, and it does not remove any other
files or the prefix directory itself. If the package was installed through npm
instead, use `npm uninstall -g penguin-agent-harness`, or point
`PENGUIN_PREFIX` at npm's global prefix.

## Troubleshooting

- `Node.js >= 20 is required`: the CLI needs Node.js 20 or newer. Install it and
  retry.
- `EBADENGINE` warnings or a failed `npm run package:deb`: building the desktop
  package needs Node.js 22.12 or newer and Bun 1.4.5 or newer.
- `TUI files are missing`: npm and `install.sh` do not include the terminal UI. Use
  `code-penguin-tui` from the Debian package, or build the
  [add-on](TUI.md#linux-installation) from a checkout.
- `Open the installed desktop application to save settings`: `penguin-desktop` is a
  read-only preview. Install the [desktop package](#desktop-package).
- `dependencies are not installed`: run `npm ci` in the checkout.
- `npm pack failed`: make sure the checkout is complete and writable.
- `command not found: penguin`: update `PATH` as shown above.
- Permission denied: choose a writable `PENGUIN_PREFIX`; the scripts never
  escalate privileges.
