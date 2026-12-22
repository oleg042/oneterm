#!/bin/sh
# Claude Code on one of oneterm's extra accounts: claude-account.sh <id> [claude args]
# The token comes from the Keychain (bin/add-account.mjs saves it there). exec, so
# the pane's process is claude itself and nothing set here reaches the shell the
# tab falls back to.
id=${1:-}
[ $# -gt 0 ] && shift
token=$(security find-generic-password -s oneterm-claude-account -a "$id" -w 2>/dev/null)
rc=$?
# Never fall back to the main login: that would spend the wrong account.
# 44 is "no such item". Anything else is the Keychain saying no (locked, or
# access denied at a prompt), and adding the account again would not fix that.
if [ $rc -ne 0 ] && [ $rc -ne 44 ]; then
  echo "[oneterm] the Keychain would not hand over this account's sign-in (locked, or access denied)."
  exit 1
fi
if [ -z "$token" ]; then
  echo "[oneterm] no saved sign-in for this account. Add it again from the new-session menu."
  exit 1
fi
unset ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN ANTHROPIC_BASE_URL
export CLAUDE_CODE_OAUTH_TOKEN="$token" ONETERM_ACCOUNT="$id"
exec claude "$@"
