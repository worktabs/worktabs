#!/bin/sh
# Adds Worktabs to the desktop's application menu for this user. The entry also gives the window
# its icon on Wayland. Run it again after moving the folder; --remove takes the entry away.
set -eu
id=io.github.worktabs.worktabs
data=${XDG_DATA_HOME:-$HOME/.local/share}
entry=$data/applications/$id.desktop
icon=$data/icons/hicolor/1024x1024/apps/$id.png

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
cp "$resources/icon.png" "$icon"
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
