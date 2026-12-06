#!/usr/bin/env bash
set -euo pipefail

archive="$*"
if [[ -z "$archive" || ! -f "$archive" ]]; then
  echo "Usage: install-tui.sh <code-penguin-tui-linux-x64.tar.gz>" >&2
  exit 2
fi
if [[ "$(uname -s)" != "Linux" || "$(uname -m)" != "x86_64" ]]; then
  echo "This add-on targets Linux x86_64 glibc." >&2
  exit 1
fi
if ! ldd --version 2>&1 | head -n 1 | grep -Eiq 'glibc|gnu libc'; then
  echo "This archive requires glibc; musl needs a separately built OpenTUI package." >&2
  exit 1
fi
if ! command -v bun >/dev/null 2>&1; then
  echo "Bun 1.4.5 or newer is required." >&2
  exit 1
fi
bun_version="$(bun --version)"
IFS=. read -r bun_major bun_minor bun_patch <<< "$bun_version"
if (( bun_major < 1 || (bun_major == 1 && bun_minor < 4) || (bun_major == 1 && bun_minor == 4 && bun_patch < 5) )); then
  echo "Bun 1.4.5 or newer is required." >&2
  exit 1
fi
if ! command -v node >/dev/null 2>&1 || [[ "$(node -p 'Number(process.versions.node.split(".")[0])')" -lt 20 ]]; then
  echo "Node.js 20 or newer is required for the shared agent backend." >&2
  exit 1
fi
if ! tar -tzf "$archive" | while IFS= read -r entry; do
  case "$entry" in tui/*|install-tui.sh) ;; *) exit 1 ;; esac
  case "$entry" in *..*) exit 1 ;; esac
done; then
  echo "The TUI archive has an unexpected path." >&2
  exit 1
fi

install_home="${PENGUIN_HOME:-$HOME/.penguin}"
mkdir -p "$install_home"
tar --no-same-owner -xzf "$archive" -C "$install_home"
echo "Installed the TUI add-on in $install_home/tui."
echo "Run penguin tui from a project directory."
