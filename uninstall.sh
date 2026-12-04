#!/bin/sh
# PENGUIN: remove a Code Penguin install created by install.sh.
#
# Only the penguin-agent-harness package directory and the penguin binary
# under $PENGUIN_PREFIX (default ~/.local) are removed.
set -eu

die() {
  printf 'uninstall.sh: error: %s\n' "$*" >&2
  exit 1
}

note() {
  printf '%s\n' "$*"
}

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
  die "refusing to uninstall with PENGUIN_PREFIX=/"
fi

case "$PREFIX" in
  /*) ;;
  *) PREFIX="$(pwd -P)/$PREFIX" ;;
esac
case "/$PREFIX/" in
  *"/../"*) die "PENGUIN_PREFIX must not contain '..' path components" ;;
esac

BIN="$PREFIX/bin/penguin"
BIN_ALIAS="$PREFIX/bin/code-penguin"
PKG_DIR="$PREFIX/lib/node_modules/penguin-agent-harness"
PKG_DIR64="$PREFIX/lib64/node_modules/penguin-agent-harness"
REMOVED=0

if [ -d "$BIN" ] && [ ! -L "$BIN" ]; then
  die "refusing to remove $BIN: it is a directory, not the installed launcher"
fi
if [ -f "$BIN" ] || [ -L "$BIN" ]; then
  rm -f "$BIN" || die "could not remove $BIN"
  note "removed binary: $BIN"
  REMOVED=1
fi

# The package also declares a "code-penguin" alias. Remove it only when it is
# the symlink npm created for this package; never touch a user's own file.
if [ -L "$BIN_ALIAS" ]; then
  ALIAS_TARGET=$(readlink "$BIN_ALIAS" 2>/dev/null || true)
  case "$ALIAS_TARGET" in
    *penguin-agent-harness*)
      rm -f "$BIN_ALIAS" || die "could not remove $BIN_ALIAS"
      note "removed binary: $BIN_ALIAS"
      REMOVED=1
      ;;
  esac
fi

for dir in "$PKG_DIR" "$PKG_DIR64"; do
  [ -d "$dir" ] || continue
  rm -rf "$dir" || die "could not remove $dir"
  note "removed package: $dir"
  REMOVED=1
done

if [ "$REMOVED" -eq 0 ]; then
  note "Code Penguin is not installed under $PREFIX."
else
  note "Code Penguin uninstalled from $PREFIX."
fi
