#!/bin/sh
# Adds Worktabs to the desktop's application menu for this user. The entry also gives the window
# its icon on Wayland. Run it again after moving the folder; --remove takes the entry away.
set -eu
id=io.github.worktabs.worktabs
data=${XDG_DATA_HOME:-$HOME/.local/share}
entry=$data/applications/$id.desktop
# The theme lists no folder for 1024 px images, so a desktop would not find one there.
icon=$data/icons/hicolor/scalable/apps/$id.svg

if [ "${1:-}" = --remove ]; then
  rm -f "$entry" "$icon"
  echo "removed $entry"
  exit 0
fi

resources=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
app=$(dirname -- "$resources")/worktabs
if [ ! -x "$app" ]; then
  echo "not found: $app" >&2
  exit 1
fi
# In Exec, a quoted argument escapes \ " ` $, the entry's own string escaping doubles each
# backslash, and % starts a field code.
quoted=$(printf '%s' "$app" | sed -e 's/[\\"`$]/\\&/g' -e 's/\\/\\\\/g' -e 's/%/%%/g')
mkdir -p "$(dirname -- "$entry")" "$(dirname -- "$icon")"
cp "$resources/icon.svg" "$icon"
cat > "$entry" <<EOF
[Desktop Entry]
Type=Application
Name=Worktabs
Comment=One window for your Claude Code and Codex conversations, one tab per git worktree
Exec="$quoted"
Icon=$id
Terminal=false
Categories=Development;
StartupWMClass=$id
EOF
echo "added $entry"
