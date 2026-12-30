#!/usr/bin/env bash
# Install this fork and enable it in place of the original extension.
set -euo pipefail
cd "$(dirname "$0")"

uuid=quicknotes@diegomarzaa.github.io
original=quicknotes@cloudchitect.com
out=$(mktemp -d)
trap 'rm -r "$out"' EXIT

gnome-extensions pack --force --out-dir="$out" \
    --extra-source=lib \
    --extra-source=icons \
    --extra-source=stylesheet.css \
    --extra-source=COPYING .
gnome-extensions install --force "$out/$uuid.shell-extension.zip"

# `gnome-extensions enable` rejects extensions the running shell has not seen yet
enabled=$(gsettings get org.gnome.shell enabled-extensions)
gsettings set org.gnome.shell enabled-extensions "$(python3 -I - "$enabled" "$uuid" "$original" <<'PY'
import ast, sys
enabled, uuid, original = sys.argv[1:]
items = ast.literal_eval(enabled.removeprefix('@as '))
print([i for i in items if i not in (uuid, original)] + [uuid])
PY
)"

echo "Installed. Restart GNOME Shell: Alt+F2, type r, Enter (or log out/in on Wayland)."
