#!/usr/bin/env bash
# Checks a built Debian package before it is published: its contents, the CLI and a start of the app.
# Nothing is installed, and the app gets its own home folder and display.
#
# Usage: scripts/smoke-deb.sh <package.deb> [Electron flags]
# Where unprivileged user namespaces are blocked (Ubuntu's default), add --no-sandbox.
set -euo pipefail

deb=${1:?"usage: scripts/smoke-deb.sh <package.deb> [Electron flags]"}
shift
version=$(dpkg-deb -f "$deb" Version)
root=$(mktemp -d -- "${TMPDIR:-/tmp}/code-penguin-smoke.XXXXXX")
app_pid=""

# shellcheck disable=SC2329 # Called by the trap.
cleanup() {
  if [[ -n "$app_pid" ]]; then
    # Let Xvfb and the app exit cleanly on SIGTERM so display locks are removed.
    kill -TERM -- "-$app_pid" 2>/dev/null || kill -TERM "$app_pid" 2>/dev/null || true
    for (( i = 0; i < 20; i++ )); do
      if ! ps -o stat= -g "$app_pid" 2>/dev/null | awk '$1 !~ /^Z/ { found = 1 } END { exit !found }'; then
        break
      fi
      sleep 0.1
    done
    kill -KILL -- "-$app_pid" 2>/dev/null || kill -KILL "$app_pid" 2>/dev/null || true
    wait "$app_pid" 2>/dev/null || true
  fi
  rm -rf -- "${root:?}"
}
trap cleanup EXIT

fail() {
  echo "smoke-deb: $*" >&2
  if [[ -f "$root/app.log" ]]; then tail -n 40 "$root/app.log" >&2; fi
  exit 1
}

dpkg-deb -x "$deb" "$root/package"
app="$root/package/opt/code-penguin"

maps=$(find "$app/resources/app/dist" -name '*.map')
[[ -z "$maps" ]] || fail "source maps in the package: $maps"
echo "No source maps in resources/app/dist"

# Read from the package itself: extracting without root can drop the owner and the setuid bit.
listing=$(dpkg-deb -c "$deb")
grep -qE '^-rwsr-xr-x root/root .* \./opt/code-penguin/chrome-sandbox$' <<< "$listing" ||
  fail "chrome-sandbox must belong to root with mode 4755"
echo "chrome-sandbox has mode 4755"

mkdir -m 700 "$root/home" "$root/runtime" "$root/tmp"
cli=$(env HOME="$root/home" node "$app/resources/app/bin/penguin.js" --version)
[[ "$cli" == "penguin version $version" ]] || fail "unexpected CLI version: $cli"
echo "$cli"

: > "$root/app.log"
# ELECTRON_RUN_AS_NODE would start plain Node.js. The other variables would reach the caller's desktop session and data.
setsid env -u ELECTRON_RUN_AS_NODE -u WAYLAND_DISPLAY -u DBUS_SESSION_BUS_ADDRESS -u PENGUIN_HOME \
  -u XDG_CONFIG_HOME -u XDG_DATA_HOME -u XDG_CACHE_HOME -u XDG_STATE_HOME \
  HOME="$root/home" XDG_RUNTIME_DIR="$root/runtime" TMPDIR="$root/tmp" \
  xvfb-run -a "$app/electron" --ozone-platform=x11 --remote-debugging-port=0 "$@" >> "$root/app.log" 2>&1 &
app_pid=$!

# The window shows the page of the local server, so its title means that Electron, the server and the window work.
for (( second = 0; second < 60; second++ )); do
  kill -0 "$app_pid" 2>/dev/null || fail "the app ended while starting"
  devtools=$(sed -nE 's#^DevTools listening on ws://(127\.0\.0\.1:[0-9]+)/.*#\1#p' "$root/app.log")
  if [[ -n "$devtools" ]]; then
    pages=$(curl -fsS --max-time 5 "http://$devtools/json/list" 2>/dev/null || true)
    if grep -q '"title": "Code Penguin"' <<< "$pages" && grep -q '"url": "http://127\.0\.0\.1:' <<< "$pages"; then
      echo "The app started and opened its window"
      exit 0
    fi
  fi
  sleep 1
done
fail "the app did not open its window within 60 seconds"
