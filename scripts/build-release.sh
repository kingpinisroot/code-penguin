#!/usr/bin/env bash
# PENGUIN: build a reproducible, offline release tarball for Linux x86_64.
#
# Output:
#   dist/release/code-penguin-<version>-linux-x64.tar.gz
#   dist/release/SHA256SUMS
#
# The tarball contains the packed package files at its root plus install.sh,
# uninstall.sh and docs/INSTALL.md, so it can be installed without a build or
# network access. Set SOURCE_DATE_EPOCH to pin archive timestamps.
set -euo pipefail

ROOT=$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
cd "$ROOT"

die() {
  printf 'build-release.sh: error: %s\n' "$*" >&2
  exit 1
}

note() {
  printf '%s\n' "$*"
}

[ "$(uname -s)" = "Linux" ] ||
  die "unsupported platform: $(uname -s) (Linux x86_64 is required)"
case "$(uname -m)" in
  x86_64 | amd64) ;;
  *) die "unsupported architecture: $(uname -m) (x86_64 is required)" ;;
esac

for cmd in node npm tar gzip sha256sum; do
  command -v "$cmd" >/dev/null 2>&1 ||
    die "$cmd is required but was not found in PATH"
done

VERSION=$(node -p 'JSON.parse(require("fs").readFileSync("package.json", "utf8")).version') ||
  die "could not read the version from package.json"
[[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+([+-][0-9A-Za-z.-]+)?$ ]] ||
  die "unexpected package version: $VERSION"

TMP=$(mktemp -d "${TMPDIR:-/tmp}/penguin-release.XXXXXX") ||
  die "could not create a temporary directory"
RELEASE_DIR="$ROOT/dist/release"
STASH=""

restore_release() {
  if [ -n "$STASH" ] && [ -d "$STASH" ]; then
    mkdir -p "$ROOT/dist"
    rm -rf "$RELEASE_DIR"
    mv "$STASH" "$RELEASE_DIR"
    STASH=""
  fi
}

cleanup() {
  restore_release
  rm -rf "$TMP"
}
trap cleanup EXIT

export npm_config_cache="$TMP/npm-cache"
export npm_config_audit=false
export npm_config_fund=false
export npm_config_update_notifier=false
export NO_UPDATE_NOTIFIER=1
mkdir -p "$npm_config_cache"

if [ "${PENGUIN_SKIP_BUILD:-0}" = "1" ]; then
  [ -f dist/penguin.mjs ] ||
    die "PENGUIN_SKIP_BUILD=1 but dist/penguin.mjs is missing"
  note "Skipping build (PENGUIN_SKIP_BUILD=1)."
else
  note "Building dist/penguin.mjs ..."
  npm run build
  [ -f dist/penguin.mjs ] ||
    die "the build finished but dist/penguin.mjs was not produced"
fi

PACK_DIR="$TMP/pack"
mkdir -p "$PACK_DIR"

# npm packs everything under "dist", so move existing release artifacts out of
# the package tree while packing to avoid nesting tarballs inside the release.
if [ -d "$RELEASE_DIR" ]; then
  STASH="$TMP/release-previous"
  mv "$RELEASE_DIR" "$STASH"
fi

note "Packing penguin-agent-harness@$VERSION ..."
npm pack --pack-destination "$PACK_DIR" --ignore-scripts

restore_release

shopt -s nullglob
TGZS=("$PACK_DIR"/*.tgz)
shopt -u nullglob
[ "${#TGZS[@]}" -eq 1 ] ||
  die "expected exactly one tarball from npm pack, found ${#TGZS[@]}"
TGZ=${TGZS[0]}

NAME="code-penguin-${VERSION}-linux-x64"
STAGE="$TMP/$NAME"
mkdir -p "$STAGE"
tar -xzf "$TGZ" -C "$STAGE" --strip-components=1
[ -f "$STAGE/package.json" ] || die "packed tarball does not contain package.json"

cp install.sh uninstall.sh "$STAGE/"
chmod 0755 "$STAGE/install.sh" "$STAGE/uninstall.sh"
mkdir -p "$STAGE/docs"
cp docs/INSTALL.md "$STAGE/docs/INSTALL.md"

EPOCH=${SOURCE_DATE_EPOCH:-$(git log -1 --format=%ct 2>/dev/null || true)}
EPOCH=${EPOCH:-0}
case "$EPOCH" in
  '' | *[!0-9]*) die "SOURCE_DATE_EPOCH must be an integer" ;;
esac

mkdir -p "$RELEASE_DIR"
TARBALL="$RELEASE_DIR/$NAME.tar.gz"
tar --sort=name --format=gnu --mtime="@$EPOCH" \
  --owner=0 --group=0 --numeric-owner \
  -cf "$TMP/$NAME.tar" -C "$TMP" "$NAME"
gzip -n -9 -f "$TMP/$NAME.tar"
mv -f "$TMP/$NAME.tar.gz" "$TARBALL"

tar -tzf "$TARBALL" >/dev/null || die "produced tarball is not readable"
(
  cd "$RELEASE_DIR"
  sha256sum "$NAME.tar.gz" >SHA256SUMS
)

note "release tarball: $TARBALL"
note "sha256: $(cut -d' ' -f1 "$RELEASE_DIR/SHA256SUMS")"
