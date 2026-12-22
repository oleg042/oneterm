#!/bin/bash
# Reload the oneterm host after editing server.mjs — safe to run FROM INSIDE a
# oneterm session.
#
# Why this exists: restarting the host drops every WebSocket, including the one
# you are typing in. That is survivable (tmux owns the sessions, the browser
# reconnects), but a SYNTAX ERROR is not: the host would crash-loop, taking the
# web UI with it, and you would have no UI left to fix it from. So check first,
# and refuse to restart a broken file.
set -uo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PORT="${PORT:-7331}"
LABEL="com.oneterm.host"

echo "checking server.mjs…"
if ! node --check "$DIR/server.mjs"; then
  echo
  echo "✗ server.mjs has a syntax error — NOT restarting."
  echo "  The current host is still running and your sessions are untouched."
  exit 1
fi

# The client script is inlined in index.html, so a broken edit there loads a
# blank page. Cheap to catch here too.
if ! node -e '
  const fs = require("fs")
  const h = fs.readFileSync(process.argv[1], "utf8")
  const m = h.match(/<script>([\s\S]*?)<\/script>\s*<\/body>/)
  if (!m) { console.error("could not find the inline client script"); process.exit(1) }
  new Function(m[1])
' "$DIR/public/index.html"; then
  echo
  echo "✗ public/index.html has a syntax error — NOT restarting."
  exit 1
fi
echo "  both files parse"

# Detection is the part that has broken most often, always the same way: an
# assumption about where Claude Code draws something, never checked. The tests
# run the shipping patterns against panes captured from live sessions, so a bad
# assumption fails here instead of showing up as a wrong dot or a stray chime.
if ! node "$DIR/test/detect.test.mjs" >/tmp/oneterm-detect.log 2>&1; then
  echo
  echo "✗ detection tests FAILED — NOT restarting."
  sed 's/^/  /' /tmp/oneterm-detect.log | tail -25
  exit 1
fi
echo "  detection tests pass ($(grep -c '✓' /tmp/oneterm-detect.log) checks)"

# The hook installer edits ~/.claude/settings.json, which Claude Code itself
# reads and other tools also write to. A bug here breaks the agent, not just
# oneterm, so it is gated like everything else. Runs against throwaway HOMEs.
if ! node "$DIR/test/install-hooks.test.mjs" >/tmp/oneterm-hooks.log 2>&1; then
  echo
  echo "✗ hook installer tests FAILED — NOT restarting."
  sed 's/^/  /' /tmp/oneterm-hooks.log | tail -25
  exit 1
fi
echo "  hook installer tests pass ($(grep -c '✓' /tmp/oneterm-hooks.log) checks)"

# The hook/pane decision has been wrong twice in opposite directions. It is a
# pure module precisely so it can be gated here rather than found by a human
# noticing a wrong dot.
if ! node "$DIR/test/agentstate.test.mjs" >/tmp/oneterm-agentstate.log 2>&1; then
  echo
  echo "✗ agent-state tests FAILED — NOT restarting."
  sed 's/^/  /' /tmp/oneterm-agentstate.log | tail -25
  exit 1
fi
echo "  agent-state tests pass ($(grep -c '✓' /tmp/oneterm-agentstate.log) checks)"

# Branching decides a label that lands in the tmux row format and an id that
# lands on a command line. Both are pure, so both are gated here.
if ! node "$DIR/test/branch.test.mjs" >/tmp/oneterm-branch.log 2>&1; then
  echo
  echo "✗ branching tests FAILED — NOT restarting."
  sed 's/^/  /' /tmp/oneterm-branch.log | tail -25
  exit 1
fi
echo "  branching tests pass ($(grep -c '✓' /tmp/oneterm-branch.log) checks)"

# An account decides whose quota a tab spends, and its token must stay in the
# Keychain. The launcher is run for real, against fake `security` and `claude`.
if ! node "$DIR/test/accounts.test.mjs" >/tmp/oneterm-accounts.log 2>&1; then
  echo
  echo "✗ account tests FAILED — NOT restarting."
  sed 's/^/  /' /tmp/oneterm-accounts.log | tail -25
  exit 1
fi
echo "  account tests pass ($(grep -c '✓' /tmp/oneterm-accounts.log) checks)"

# Groups decide where a dragged tab lands and which tmux option it gets, and
# the page imports the very same module. One wrong rule loses a tab's group or
# leaves a group of one, so the drop rules are gated like the branch ones.
if ! node "$DIR/test/groups.test.mjs" >/tmp/oneterm-groups.log 2>&1; then
  echo
  echo "✗ branch group tests FAILED — NOT restarting."
  sed 's/^/  /' /tmp/oneterm-groups.log | tail -25
  exit 1
fi
echo "  branch group tests pass ($(grep -c '✓' /tmp/oneterm-groups.log) checks)"

# Folders decide which tabs a chip shows, where a filed tab lands and what the
# registry file keeps. The page and the host import the same module, so one
# wrong rule hides a tab or splits a group.
for t in folders folderstore; do
  if ! node "$DIR/test/$t.test.mjs" >/tmp/oneterm-$t.log 2>&1; then
    echo
    echo "✗ folder tests ($t) FAILED — NOT restarting."
    sed 's/^/  /' /tmp/oneterm-$t.log | tail -25
    exit 1
  fi
  echo "  folder tests ($t) pass ($(grep -c '✓' /tmp/oneterm-$t.log) checks)"
done

# The tab snapshot is what brings tabs back after a crash. A bad parse or a
# snapshot that drops missing entries would lose them again on the next boot.
if ! node "$DIR/test/tabsnap.test.mjs" >/tmp/oneterm-tabsnap.log 2>&1; then
  echo
  echo "✗ tab snapshot tests FAILED — NOT restarting."
  sed 's/^/  /' /tmp/oneterm-tabsnap.log | tail -25
  exit 1
fi
echo "  tab snapshot tests pass ($(grep -c '✓' /tmp/oneterm-tabsnap.log) checks)"

# Transcript prompts drive the Messages drawer and the scroll-to anchor match.
if ! node "$DIR/test/messages.test.mjs" >/tmp/oneterm-messages.log 2>&1; then
  echo
  echo "✗ messages tests FAILED — NOT restarting."
  sed 's/^/  /' /tmp/oneterm-messages.log | tail -25
  exit 1
fi
echo "  messages tests pass ($(grep -c '✓' /tmp/oneterm-messages.log) checks)"

# The Links side of the same drawer.
if ! node "$DIR/test/links.test.mjs" >/tmp/oneterm-links.log 2>&1; then
  echo
  echo "✗ links tests FAILED — NOT restarting."
  sed 's/^/  /' /tmp/oneterm-links.log | tail -25
  exit 1
fi
echo "  links tests pass ($(grep -c '✓' /tmp/oneterm-links.log) checks)"

# The /messages and /scroll-to routes themselves, on an isolated host.
if ! node "$DIR/test/e2e-messages.mjs" >/tmp/oneterm-e2e-messages.log 2>&1; then
  echo
  echo "✗ messages route e2e FAILED — NOT restarting."
  sed 's/^/  /' /tmp/oneterm-e2e-messages.log | tail -25
  exit 1
fi
echo "  messages route e2e pass ($(grep -c '✓' /tmp/oneterm-e2e-messages.log) checks)"

# The awake switch writes a sudoers rule. A rule that drifts from the commands
# the host sends makes the switch ask for a password; a broader one is a hole.
if ! node "$DIR/test/sleep.test.mjs" >/tmp/oneterm-sleep.log 2>&1; then
  echo
  echo "✗ awake switch tests FAILED — NOT restarting."
  sed 's/^/  /' /tmp/oneterm-sleep.log | tail -25
  exit 1
fi
echo "  awake switch tests pass ($(grep -c '✓' /tmp/oneterm-sleep.log) checks)"

# The clipboard path is silent when it breaks — a drag just quietly copies
# nothing — and its set-clipboard mode is a security setting: 'on' would let
# any program in a pane write your clipboard. Both are proved on the wire.
if ! node "$DIR/test/clipboard.test.mjs" >/tmp/oneterm-clipboard.log 2>&1; then
  echo
  echo "✗ clipboard tests FAILED — NOT restarting."
  sed 's/^/  /' /tmp/oneterm-clipboard.log | tail -25
  exit 1
fi
echo "  clipboard tests pass ($(grep -c '✓' /tmp/oneterm-clipboard.log) checks)"

# What a session runs after claude exits. A regression here types escape codes
# into your shell on every mouse move.
if ! bash "$DIR/test/fallback-shell.test.sh" >/tmp/oneterm-fallback.log 2>&1; then
  echo
  echo "✗ fallback shell tests FAILED — NOT restarting."
  sed 's/^/  /' /tmp/oneterm-fallback.log | tail -20
  exit 1
fi
echo "  fallback shell tests pass ($(grep -c '✓' /tmp/oneterm-fallback.log) checks)"

# The hook runs inside Claude Code's critical path on EVERY session on the
# machine, so its failure modes matter more than its features. One of them —
# draining stdin before gating — decides whether a big pasted prompt gives
# Claude Code a broken pipe.
if ! bash "$DIR/test/hook-script.test.sh" >/tmp/oneterm-hookscript.log 2>&1; then
  echo
  echo "✗ hook script tests FAILED — NOT restarting."
  sed 's/^/  /' /tmp/oneterm-hookscript.log | tail -20
  exit 1
fi
echo "  hook script tests pass ($(grep -c '✓' /tmp/oneterm-hookscript.log) checks)"

# The status line wrapper runs on every RENDER of every session, and it holds a
# setting the user may already have been using. It also has to survive this
# very script: the host goes down for a moment here, and a reading reported
# into that gap must be retried rather than silently marked as sent.
if ! bash "$DIR/test/statusline.test.sh" >/tmp/oneterm-statusline.log 2>&1; then
  echo
  echo "✗ status line tests FAILED — NOT restarting."
  sed 's/^/  /' /tmp/oneterm-statusline.log | tail -20
  exit 1
fi
echo "  status line tests pass ($(grep -c '✓' /tmp/oneterm-statusline.log) checks)"

OLD_PID=$(curl -sf --max-time 1 "http://127.0.0.1:$PORT/health" 2>/dev/null \
          | sed -n 's/.*"pid":\([0-9]*\).*/\1/p')
SESSIONS_BEFORE=$(tmux ls -F '#{session_name}' 2>/dev/null | grep -c '^oneterm_' || echo 0)

echo "restarting host (was pid ${OLD_PID:-none})…"
launchctl kickstart -k "gui/$UID/$LABEL" >/dev/null 2>&1

for _ in $(seq 1 40); do
  NEW_PID=$(curl -sf --max-time 1 "http://127.0.0.1:$PORT/health" 2>/dev/null \
            | sed -n 's/.*"pid":\([0-9]*\).*/\1/p')
  [ -n "$NEW_PID" ] && [ "$NEW_PID" != "$OLD_PID" ] && break
  sleep 0.25
done

SESSIONS_AFTER=$(tmux ls -F '#{session_name}' 2>/dev/null | grep -c '^oneterm_' || echo 0)

if [ -z "${NEW_PID:-}" ]; then
  echo "✗ host did not come back — check ~/Library/Logs/oneterm/host.err"
  exit 1
fi

# A route can be dead while the host is perfectly healthy — /skills spent
# several commits returning {"error":"skillIndex is not defined"} because an
# edit deleted the function, and nothing here noticed. Smoke the endpoints.
FAILED=""
for ep in health sessions skills projects; do
  # 30s, not 5. This runs the instant the host is back, when /skills has to
  # BUILD its index (find -L across every skill dir) before it can answer.
  # Measured cold at 5.22s against 157 skills — just over the old 5s limit, so
  # the smoke test failed a perfectly healthy route, intermittently, forever.
  # A guard that cries wolf gets ignored, which defeats the point of having it.
  # A genuinely broken route still fails fast: it returns {"error":...}.
  BODY=$(curl -sf --max-time 30 "http://127.0.0.1:$PORT/$ep" 2>/dev/null)
  case "$BODY" in
    ''|*'"error"'*) FAILED="$FAILED /$ep" ;;
  esac
done
if [ -n "$FAILED" ]; then
  echo "✗ host is up but these routes are broken:$FAILED"
  echo "  check ~/Library/Logs/oneterm/host.log for [route error]"
  exit 1
fi

echo "✓ host up as pid $NEW_PID"
echo "✓ routes healthy: /health /sessions /skills /projects"
echo "✓ sessions: $SESSIONS_BEFORE before, $SESSIONS_AFTER after (tmux kept them)"
echo
echo "The browser reconnects on its own. Reload the tab only if you changed index.html."
