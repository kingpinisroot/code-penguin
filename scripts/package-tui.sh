#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd "$(dirname "$0")/.." && pwd)"
if [[ "$(uname -s)" != "Linux" || "$(uname -m)" != "x86_64" ]]; then
  echo "TUI packaging currently targets Linux x86_64 glibc." >&2
  exit 1
fi
if ! command -v bun >/dev/null 2>&1; then
  echo "Bun 1.4.5 or newer is required to package the TUI." >&2
  exit 1
fi
bun_version="$(bun --version)"
IFS=. read -r bun_major bun_minor bun_patch <<< "$bun_version"
if (( bun_major < 1 || (bun_major == 1 && bun_minor < 4) || (bun_major == 1 && bun_minor == 4 && bun_patch < 5) )); then
  echo "Bun 1.4.5 or newer is required to package the TUI." >&2
  exit 1
fi
if ! ldd --version 2>&1 | head -n 1 | grep -Eiq 'glibc|gnu libc'; then
  echo "Build this artifact on a glibc Linux x86_64 host; musl needs its matching OpenTUI binary." >&2
  exit 1
fi

cd "$repo_root"
if [[ ! -f tui/bun.lock ]]; then
  echo "Missing tui/bun.lock; generate it with 'cd tui && bun install --production', commit it, then package again." >&2
  exit 1
fi
stage="$(mktemp -d)"
trap 'rm -rf -- "$stage"' EXIT
mkdir "$stage/tui"
cp -r tui/package.json tui/bun.lock tui/tsconfig.json tui/src "$stage/tui/"
cp scripts/install-tui.sh "$stage/"
bun install --cwd "$stage/tui" --frozen-lockfile --production
test -d "$stage/tui/node_modules/@opentui/core-linux-x64"
mkdir -p dist
tar --sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner \
  -czf dist/code-penguin-tui-linux-x64.tar.gz -C "$stage" tui install-tui.sh
echo "Created dist/code-penguin-tui-linux-x64.tar.gz"
