#!/bin/sh
# Process wrapper for the Claude Code extension in WSL (claudeCode.claudeProcessWrapper), which
# claude-wrap.exe is on Windows: claude-wrap <path-to-claude> <args...>
#
# claude replaces this script, so WORKTABS_PROC_ID (this process's id) is claude's own: it goes
# into every hook, where the app tells the extension panels' conversations apart, and the WSL
# agent watches it to see the panel's claude end. The app's hooks are given with --settings
# when WORKTABS_CLAUDE_SETTINGS names its settings file, so they apply to the sessions it
# manages only. Worktabs writes this file into the distribution.
WORKTABS_PROC_ID=$$
export WORKTABS_PROC_ID
# Local MCP (Settings > Local MCP): the WSL agent beside this script asks the app for claude's
# token, with claude's key. The answer is the token, then the one --mcp-config=<JSON> argument.
# The token goes only into claude's environment, never on its command line. Neither key goes on
# to claude, so nothing claude runs can ask for a token. The token stops when claude ends: the
# agent watches this process, which claude becomes.
token=
mcp=
if [ -n "$WORKTABS_CLAUDE_MCP_KEY" ] && [ -n "$WORKTABS_NODE" ] && [ $# -gt 0 ]; then
  answer=$("$WORKTABS_NODE" "$(dirname "$0")/wsl-agent.js" token claude 2>/dev/null)
  token=$(printf '%s\n' "$answer" | sed -n 1p)
  mcp=$(printf '%s\n' "$answer" | sed -n 2p)
  case $token in
    *[!0-9a-f]*) token= ;;
  esac
  [ ${#token} -eq 64 ] || token=
  [ -n "$token" ] || mcp=
fi
unset WORKTABS_CLAUDE_MCP_KEY WORKTABS_CODEX_MCP_KEY WORKTABS_AGENT_MCP_TOKEN answer
if [ -n "$token" ]; then
  WORKTABS_AGENT_MCP_TOKEN=$token
  export WORKTABS_AGENT_MCP_TOKEN
fi
unset token
# --settings goes right after claude's path, before the extension's arguments. claude takes it
# there as an option of its own, also in front of a subcommand, and rejects it after one: the
# extension runs "auth status --json" to check the sign-in, and
# "--setting-sources user workspace-trust --json" to ask whether the folder is trusted. Telling a
# session from a subcommand by its first argument failed on the latter. A subcommand starts no
# session, so the hooks in the file do not run there. The MCP argument goes first, as
# claude-wrap.exe puts it.
if [ $# -gt 0 ] && { [ -n "$WORKTABS_CLAUDE_SETTINGS" ] || [ -n "$mcp" ]; }; then
  claude=$1
  shift
  if [ -n "$mcp" ] && [ -n "$WORKTABS_CLAUDE_SETTINGS" ]; then
    exec "$claude" "$mcp" --settings "$WORKTABS_CLAUDE_SETTINGS" "$@"
  elif [ -n "$mcp" ]; then
    exec "$claude" "$mcp" "$@"
  fi
  exec "$claude" --settings "$WORKTABS_CLAUDE_SETTINGS" "$@"
fi
exec "$@"
