#!/usr/bin/env bash
set -euo pipefail

# Build on the same Ubuntu 22.04 runner as the app to keep its glibc baseline.
# Jammy's libxkbcommon 1.4 cannot expand %S in XKB symbols includes.
commit=dc9d1117c156b7377186a9b737df162270083008 # xkbcommon-1.13.3
sha256=04669bf4b53dbb5d50102e35e431e9a49bb8373066aa9d91396664bff791ab8d
work_dir=$(mktemp -d "${RUNNER_TEMP}/appimage-xkbcommon.XXXXXX")
cd "$work_dir"

curl --fail --silent --show-error --location --retry 3 \
  "https://codeload.github.com/xkbcommon/libxkbcommon/tar.gz/${commit}" -o source.tar.gz
printf '%s  source.tar.gz\n' "$sha256" | sha256sum --check
mkdir source
tar -xf source.tar.gz --strip-components=1 -C source

python3 -m venv meson-env
meson-env/bin/pip install --disable-pip-version-check --only-binary=:all: meson==1.7.2
meson-env/bin/meson setup build source --buildtype=release \
  -Dxkb-config-root=/usr/share/X11/xkb -Denable-tools=false -Denable-wayland=false \
  -Denable-x11=false -Denable-xkbregistry=false
meson-env/bin/meson compile -C build xkbcommon
meson-env/bin/meson test -C build buffercomp

# Tauri stages these before linuxdeploy, which skips files already in the AppDir.
# Keep the replacement and its license out of the deb and rpm bundles.
jq -n --arg lib "$work_dir/build/libxkbcommon.so.0" --arg license "$work_dir/source/LICENSE" '
  {bundle: {linux: {appimage: {files: {
    "/usr/lib/libxkbcommon.so.0": $lib,
    "/usr/share/doc/libxkbcommon0/copyright": $license
  }}}}}
' > appimage.json
printf 'args=--config %s/appimage.json\n' "$work_dir" >> "$GITHUB_OUTPUT"
