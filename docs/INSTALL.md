# Installing Code Penguin

Code Penguin's CLI is a single dependency-free Node.js bundle. The desktop app
is a separate Ubuntu amd64 package (see [Desktop package](#desktop-package)).
The CLI installer is offline-friendly: it builds and packs the local checkout and
installs the result into a user-owned prefix. It never uses `sudo` or changes
your global npm configuration. The default prefix is user-owned; if you choose
a custom system prefix, that is your responsibility.

## Supported platform

- Linux x86_64 (Ubuntu and compatible distributions)
- Node.js >= 20 and the npm version bundled with it
- No root privileges for the CLI installer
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
penguin version 0.6.0
```

`penguin doctor` prints the environment report. It exits with status 1 only when
a required check fails; optional warnings (for example an optional tool or an
unconfigured API key) do not invalidate the installation.

## Desktop package

For published versions, download the amd64 Debian package and `SHA256SUMS`
from the same [GitHub release](https://github.com/kingpinisroot/code-penguin/releases/latest).
In the download directory, run `sha256sum --check --ignore-missing SHA256SUMS` before installing
the matching file with `sudo apt install ./code-penguin-desktop_<version>_amd64.deb`.

For maintainers, pushing a tag such as `v0.6.0` that matches the version in
`package.json` starts the release workflow. It typechecks, tests, builds the
package and publishes it with checksums and generated notes. Ordinary branch
pushes do not publish releases.

The Debian package bundles Electron, the CLI and the terminal UI. Building it
needs Node.js 22.12 or newer and Bun 1.4.5 or newer:

```sh
npm ci
npm run package:deb
sudo apt install ./dist/packages/code-penguin-desktop_<version>_amd64.deb
```

Open **Code Penguin** from Applications. The package also provides
`code-penguin-tui`, which needs Node.js 20+ and Bun 1.4.5+ on `PATH`. Remove the
package with `sudo apt remove code-penguin-desktop`; saved sessions and settings
in `~/.penguin` are kept.

## npm global route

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

Release artifacts are built with:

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
- `<prefix>/bin/code-penguin` (only when it is the package's npm alias)
- `<prefix>/lib/node_modules/penguin-agent-harness`
- `<prefix>/lib64/node_modules/penguin-agent-harness` (only if present)

The script refuses an empty prefix or `/`, and it does not remove any other
files or the prefix directory itself. If the package was installed through npm
instead, use `npm uninstall -g penguin-agent-harness`, or point
`PENGUIN_PREFIX` at npm's global prefix.

## Troubleshooting

- `Node.js >= 20 is required`: install Node.js 20 or newer and retry.
- `dependencies are not installed`: run `npm ci` in the checkout.
- `npm pack failed`: make sure the checkout is complete and writable.
- `command not found: penguin`: update `PATH` as shown above.
- Permission denied: choose a writable `PENGUIN_PREFIX`; the scripts never
  escalate privileges.
