#!/usr/bin/env bash
set -euo pipefail

cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
[[ "$(dpkg --print-architecture)" == amd64 ]] || { echo "Build on Ubuntu amd64." >&2; exit 1; }
version=$(node -p "require('./package.json').version")
runtime=node_modules/electron/dist
if [[ ! -x "$runtime/electron" ]]; then node node_modules/electron/install.js; fi

npm run build
npm run package:linux-tui
stage=$(mktemp -d -- "${TMPDIR:-/tmp}/code-penguin-deb.XXXXXX")
trap 'rm -rf -- "${stage:?}"' EXIT
app="$stage/opt/code-penguin"
install -d "$app" "$stage/DEBIAN" "$stage/usr/bin" "$stage/usr/share/applications" \
  "$stage/usr/share/doc/code-penguin"
cp -a "$runtime/." "$app/"
chmod 4755 "$app/chrome-sandbox"
install -d "$app/resources/app/dist" "$app/resources/app/bin"
install -m 644 electron.mjs "$app/resources/app/"
install -d "$app/resources/app/dist/electron"
install -m 644 dist/electron/preload.cjs "$app/resources/app/dist/electron/"
install -d "$app/resources/app/electron"
install -m 644 electron/*.mjs "$app/resources/app/electron/"
install -m 644 dist/penguin.mjs "$app/resources/app/dist/"
install -m 755 bin/penguin.js "$app/resources/app/bin/"
install -d "$app/resources/app/dist/desktop"
install -m 644 dist/desktop/{server.mjs,app.mjs,dictation-worker.mjs,dictation-recorder.mjs,index.html,style.css,256.png,brave.svg,geist.woff2,geist-mono.woff2} \
  "$app/resources/app/dist/desktop/"
for logos in provider-logos plugin-logos; do
  install -d "$app/resources/app/dist/desktop/$logos"
  install -m 644 "dist/desktop/$logos/"*.svg "$app/resources/app/dist/desktop/$logos/"
done
# Speech recognition loads native libraries, so its packages ship unbundled.
for package in transcribe-cpp @transcribe-cpp/linux-x64-cpu-vulkan koffi @koromix/koffi-linux-x64; do
  install -d "$app/resources/app/node_modules/$package"
  cp -a "node_modules/$package/." "$app/resources/app/node_modules/$package/"
done
rm -rf -- "$app/resources/app/node_modules/koffi/"{vendor,doc,CHANGELOG.md} "$app/resources/app/node_modules/transcribe-cpp/scripts"
# The terminal's PTY: only its JavaScript and the pty.node built for this machine (no other platforms' prebuilds).
if [ ! -f node_modules/node-pty/build/Release/pty.node ]; then
  echo "node-pty is not built: run npm rebuild node-pty (needs python3, make and g++)." >&2
  exit 1
fi
install -d "$app/resources/app/node_modules/node-pty/build/Release"
cp -a node_modules/node-pty/{package.json,LICENSE,lib} "$app/resources/app/node_modules/node-pty/"
install -m 644 node_modules/node-pty/build/Release/pty.node "$app/resources/app/node_modules/node-pty/build/Release/"
rm -rf -- "$app/resources/app/node_modules/node-pty/lib/"*.test.js "$app/resources/app/node_modules/node-pty/lib/"*.map
chmod -R u=rwX,go=rX "$app/resources/app/node_modules"
tar -xzf dist/code-penguin-tui-linux-x64.tar.gz -C "$app/resources/app" tui
find "$app/resources/app/dist" -name '*.map' -delete
for size in 16 32 48 64 128 256; do
  install -Dm644 "src/desktop/icons/${size}.png" "$stage/usr/share/icons/hicolor/${size}x${size}/apps/code-penguin.png"
done
install -m 644 LICENSE "$stage/usr/share/doc/code-penguin/copyright"
install -m 644 node_modules/@fontsource-variable/geist/LICENSE "$stage/usr/share/doc/code-penguin/geist-license"
install -m 644 node_modules/@fontsource-variable/geist-mono/LICENSE "$stage/usr/share/doc/code-penguin/geist-mono-license"
install -m 644 docs/tabler-icons-LICENSE "$stage/usr/share/doc/code-penguin/tabler-icons-license"
install -m 644 node_modules/marked/LICENSE "$stage/usr/share/doc/code-penguin/marked-license"
install -m 644 node_modules/highlight.js/LICENSE "$stage/usr/share/doc/code-penguin/highlight-license"
install -m 644 node_modules/transcribe-cpp/LICENSE "$stage/usr/share/doc/code-penguin/transcribe-cpp-license"
install -m 644 node_modules/koffi/LICENSE.txt "$stage/usr/share/doc/code-penguin/koffi-license"
install -m 644 node_modules/node-pty/LICENSE "$stage/usr/share/doc/code-penguin/node-pty-license"
for license in node_modules/{@xterm,@codemirror,@lezer}/*/LICENSE node_modules/{crelt,style-mod,w3c-keyname}/LICENSE; do
  name=${license#node_modules/}; name=${name%/LICENSE}; name=${name#@}
  install -m 644 "$license" "$stage/usr/share/doc/code-penguin/${name//\//-}-license"
done
install -d "$stage/usr/share/doc/code-penguin/transcribe-cpp-native"
install -m 644 node_modules/@transcribe-cpp/linux-x64-cpu-vulkan/licenses/* "$stage/usr/share/doc/code-penguin/transcribe-cpp-native/"
printf '{"name":"code-penguin","version":"%s","type":"module","main":"electron.mjs"}\n' "$version" > "$app/resources/app/package.json"
cat > "$stage/usr/bin/code-penguin-desktop" <<'LAUNCHER'
#!/bin/sh
exec /opt/code-penguin/electron "$@"
LAUNCHER
chmod 755 "$stage/usr/bin/code-penguin-desktop"
cat > "$stage/usr/bin/code-penguin-tui" <<'LAUNCHER'
#!/bin/sh
if ! command -v node >/dev/null 2>&1 || [ "$(node -p 'process.versions.node.split(".")[0]')" -lt 20 ]; then
  echo 'Node.js 20 or newer is required to use code-penguin-tui.' >&2
  exit 1
fi
app="$(dirname "$(readlink -f "$0")")/../../opt/code-penguin/resources/app"
app="$(cd "$app" && pwd)" || exit 1
export PENGUIN_TUI_ROOT="${PENGUIN_TUI_ROOT:-$app/tui}"
exec node "$app/bin/penguin.js" tui "$@"
LAUNCHER
chmod 755 "$stage/usr/bin/code-penguin-tui"
cat > "$stage/usr/share/applications/code-penguin.desktop" <<'LAUNCHER'
[Desktop Entry]
Type=Application
Name=Code Penguin
Comment=AI coding workspace
Exec=code-penguin-desktop
Icon=code-penguin
Terminal=false
Categories=Development;
StartupWMClass=code-penguin
LAUNCHER
size=$(du -sk "$stage" | cut -f1)
cat > "$stage/DEBIAN/control" <<CONTROL
Package: code-penguin-desktop
Version: $version
Section: devel
Priority: optional
Architecture: amd64
Maintainer: Code Penguin contributors
Installed-Size: $size
Depends: libasound2t64 | libasound2, libatk1.0-0t64 | libatk1.0-0, libatk-bridge2.0-0t64 | libatk-bridge2.0-0, libatspi2.0-0t64 | libatspi2.0-0, libc6, libcairo2, libcups2t64 | libcups2, libdbus-1-3, libdrm2, libexpat1, libgbm1, libglib2.0-0t64 | libglib2.0-0, libgtk-3-0t64 | libgtk-3-0, libnspr4, libnss3, libpango-1.0-0, libudev1, libx11-6, libxcb1, libxcomposite1, libxdamage1, libxext6, libxfixes3, libxkbcommon0, libxrandr2, libstdc++6
Recommends: libvulkan1, bubblewrap (>= 0.8), gnome-keyring, libsecret-1-0
Description: Code Penguin AI coding workspace
 Chat with coding agents, review workspace actions and connect MCP servers.
 The Electron runtime and Code Penguin agent harness are bundled.
 The terminal interface is available as code-penguin-tui with Node.js 20+
 and Bun 1.4.5+ on PATH.
CONTROL
mkdir -p dist/packages
package="dist/packages/code-penguin-desktop_${version}_amd64.deb"
dpkg-deb --root-owner-group -Zxz -z3 --build "$stage" "$package"
