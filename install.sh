#!/bin/sh
# PENGUIN: offline, user-local installer for the Code Penguin CLI.
#
# Builds the bundle, packs the npm package from this checkout (or prebuilt
# release tarball), and installs it under $PENGUIN_PREFIX (default ~/.local).
# No sudo, no network, and no changes to the user's global npm configuration.
set -eu

ROOT=$(CDPATH= cd "$(dirname "$0")" && pwd -P)
DIST_FILE="$ROOT/dist/penguin.mjs"

die() {
  printf 'install.sh: error: %s\n' "$*" >&2
  exit 1
}

note() {
  printf '%s\n' "$*"
}

# --- platform -------------------------------------------------------------

OS=$(uname -s 2>/dev/null || true)
ARCH=$(uname -m 2>/dev/null || true)
[ "$OS" = "Linux" ] ||
  die "unsupported platform: ${OS:-unknown} (Linux x86_64 is required)"
case "$ARCH" in
  x86_64 | amd64) ;;
  *) die "unsupported architecture: ${ARCH:-unknown} (x86_64 is required)" ;;
esac

# --- prerequisites --------------------------------------------------------

command -v node >/dev/null 2>&1 ||
  die "Node.js is required but 'node' was not found in PATH"
command -v npm >/dev/null 2>&1 ||
  die "npm is required but 'npm' was not found in PATH"
command -v mktemp >/dev/null 2>&1 ||
  die "mktemp is required but was not found in PATH"
command -v tar >/dev/null 2>&1 ||
  die "tar is required but was not found in PATH"

NODE_VERSION=$(node --version 2>/dev/null || true)
[ -n "$NODE_VERSION" ] || die "could not run 'node --version'"
NODE_MAJOR=$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || true)
case "$NODE_MAJOR" in
  '' | *[!0-9]*) die "could not determine the Node.js version (got '$NODE_VERSION')" ;;
esac
[ "$NODE_MAJOR" -ge 20 ] ||
  die "Node.js >= 20 is required (found $NODE_VERSION)"

NPM_VERSION=$(npm --version 2>/dev/null || true)
[ -n "$NPM_VERSION" ] || die "could not run 'npm --version'"

# --- install prefix -------------------------------------------------------

if [ "${PENGUIN_PREFIX+x}" = "x" ]; then
  PREFIX=$PENGUIN_PREFIX
  [ -n "$PREFIX" ] || die "PENGUIN_PREFIX must not be empty"
else
  [ -n "${HOME:-}" ] ||
    die "HOME is not set; set PENGUIN_PREFIX to choose an install directory"
  PREFIX="$HOME/.local"
fi

while [ "$PREFIX" != "/" ] && [ "${PREFIX%/}" != "$PREFIX" ]; do
  PREFIX=${PREFIX%/}
done
[ -n "$PREFIX" ] || die "PENGUIN_PREFIX must not be empty"
if [ "$PREFIX" = "/" ]; then
  die "refusing to install into PENGUIN_PREFIX=/"
fi

case "$PREFIX" in
  /*) ;;
  *) PREFIX="$(pwd -P)/$PREFIX" ;;
esac
case "/$PREFIX/" in
  *"/../"*) die "PENGUIN_PREFIX must not contain '..' path components" ;;
esac

# --- verify the package sources ------------------------------------------

[ -f "$ROOT/package.json" ] ||
  die "package.json not found in $ROOT; run install.sh from a checkout or release tarball"

META=$(PKG_FILE="$ROOT/package.json" node -e '
const fs = require("fs");
let pkg;
try {
  pkg = JSON.parse(fs.readFileSync(process.env.PKG_FILE, "utf8"));
} catch (error) {
  console.error(error.message);
  process.exit(1);
}
const bin = pkg.bin && typeof pkg.bin === "object" ? pkg.bin.penguin : pkg.bin;
process.stdout.write(
  [pkg.name || "", pkg.version || "", typeof bin === "string" ? bin : ""].join("\n"),
);
') || die "package.json is not valid JSON"

PKG_NAME=$(printf '%s\n' "$META" | sed -n '1p')
PKG_VERSION=$(printf '%s\n' "$META" | sed -n '2p')
BIN_REL=$(printf '%s\n' "$META" | sed -n '3p')

[ "$PKG_NAME" = "penguin-agent-harness" ] ||
  die "package.json name must be 'penguin-agent-harness' (found '${PKG_NAME:-<empty>}')"
[ -n "$PKG_VERSION" ] || die "package.json is missing a version"
[ -n "$BIN_REL" ] || die "package.json must declare a 'penguin' bin entry"
case "$BIN_REL" in
  /* | *..*) die "unexpected bin path in package.json: $BIN_REL" ;;
esac
[ -f "$ROOT/$BIN_REL" ] ||
  die "package.json bin entry '$BIN_REL' does not exist"

# --- temporary npm state --------------------------------------------------

TMP=$(mktemp -d "${TMPDIR:-/tmp}/penguin-install.XXXXXX") ||
  die "could not create a temporary directory"
cleanup() {
  rm -rf "$TMP"
}
trap cleanup 0
trap 'exit 130' 1 2 15

export npm_config_cache="$TMP/npm-cache"
export npm_config_audit=false
export npm_config_fund=false
export npm_config_update_notifier=false
export NO_UPDATE_NOTIFIER=1
mkdir -p "$npm_config_cache" || die "could not create a temporary npm cache"

# --- build ----------------------------------------------------------------

SKIP_BUILD=${PENGUIN_SKIP_BUILD:-0}
if [ "$SKIP_BUILD" = "1" ]; then
  [ -f "$DIST_FILE" ] ||
    die "PENGUIN_SKIP_BUILD=1 but dist/penguin.mjs is missing; build first or use a release tarball"
  note "Using the existing build (PENGUIN_SKIP_BUILD=1)."
elif [ ! -f "$ROOT/build.js" ] && [ -f "$DIST_FILE" ]; then
  note "Prebuilt release layout detected; skipping the build."
else
  [ -f "$ROOT/build.js" ] ||
    die "build.js is missing and dist/penguin.mjs was not found; use a release tarball"
  [ -f "$ROOT/src/cli.ts" ] ||
    die "src/cli.ts is missing; this is not a complete source checkout"
  [ -d "$ROOT/node_modules" ] ||
    die "dependencies are not installed; run 'npm install' in $ROOT first"

  note "Building dist/penguin.mjs ..."
  if ! (cd "$ROOT" && npm run build); then
    die "build failed; run 'npm install' in $ROOT and try again"
  fi
  [ -f "$DIST_FILE" ] ||
    die "the build finished but dist/penguin.mjs was not produced"
fi

# --- pack -----------------------------------------------------------------

note "Packing penguin-agent-harness@$PKG_VERSION ..."
PACK_LOG="$TMP/npm-pack.log"
if ! (cd "$ROOT" && npm pack --pack-destination "$TMP" --ignore-scripts >"$PACK_LOG" 2>&1); then
  cat "$PACK_LOG" >&2 || true
  die "npm pack failed"
fi

TGZ=""
for candidate in "$TMP"/*.tgz; do
  [ -f "$candidate" ] || continue
  TGZ=$candidate
  break
done
[ -n "$TGZ" ] || die "npm pack did not produce a tarball"
tar -tzf "$TGZ" >/dev/null 2>&1 || die "the packed tarball is not readable"

# --- install --------------------------------------------------------------

note "Installing into $PREFIX ..."
INSTALL_LOG="$TMP/npm-install.log"
if ! npm install -g --prefix "$PREFIX" \
  --offline --ignore-scripts --no-audit --no-fund "$TGZ" >"$INSTALL_LOG" 2>&1; then
  cat "$INSTALL_LOG" >&2 || true
  die "npm install failed"
fi

BIN="$PREFIX/bin/penguin"
[ -f "$BIN" ] || die "npm finished but did not create $BIN"
[ -x "$BIN" ] || die "installed binary is not executable: $BIN"

INSTALLED_VERSION=$("$BIN" --version 2>&1) ||
  die "installed binary could not run '--version'"

PKG_DIR="$PREFIX/lib/node_modules/$PKG_NAME"
[ -d "$PKG_DIR" ] || PKG_DIR="$PREFIX/lib64/node_modules/$PKG_NAME"
[ -d "$PKG_DIR" ] || die "npm finished but the package directory was not found under $PREFIX"

printf '\nCode Penguin installed successfully.\n'
printf '  prefix:   %s\n' "$PREFIX"
printf '  binary:   %s\n' "$BIN"
printf '  version:  %s\n' "$INSTALLED_VERSION"
printf '  package:  %s\n' "$PKG_DIR"

case ":${PATH:-}:" in
  *":$PREFIX/bin:"*) ;;
  *)
    printf '\nAdd the binary to your PATH:\n'
    printf '  export PATH="%s/bin:$PATH"\n' "$PREFIX"
    printf 'Add that line to your shell profile, then open a new shell.\n'
    ;;
esac
