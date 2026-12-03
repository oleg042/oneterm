# oneterm - Everything you love about the terminal without everything you hate.


[![tests](https://github.com/oleg042/oneterm/actions/workflows/tests.yml/badge.svg)](https://github.com/oleg042/oneterm/actions/workflows/tests.yml)



Your terminal, in a Chrome tab. Built for running several Claude Code sessions
without losing track of them.

It is **local software**, not a web app. There is no server, no account, no
telemetry and nothing leaves your machine. Chrome is only the window.

```
Chrome  ←WebSocket→  host (node)  ←pty→  tmux  ←→  claude
```

Every session is a **tmux** session, so the host owns nothing. It can crash, be
restarted, or be replaced with a new version mid-task and your work is
untouched — tmux is still holding it. `tmux ls` is the only source of truth for
what exists; there is no session list to drift out of sync.

## What it does

- **All your sessions in one rail**, each showing whether it is working, idle,
  or blocked waiting on you — driven by Claude Code's own lifecycle hooks and
  its session registry, with pane-matching as a fallback.
- **A sound when a session needs you**, so you can leave it alone.
- **Resume any past conversation from any folder** in two keystrokes, sorted by
  when you last actually spoke in it.
- **Branch any session** — the branch button on a tab (click twice), or
  ⌘⇧B, forks the conversation into a new tab right under it. The original is
  never touched; press Esc Esc in the branch to rewind it further back.
- **Copy a session's id** — the small copy icon after a tab's CC tag puts
  that tab's Claude Code session id on the clipboard, ready for
  `claude --resume <id>` anywhere else. Read from Claude Code's own session
  registry, so it is right even before the first message.
- **Branch groups** — a branch and the tab it came from share a coloured line
  and tint in the rail, so renamed branches still read as one piece of work.
  Hold a dragged tab over another for a moment to group the two; drag a tab
  half a row past a group's edge to take it out. Drag a group's line to move
  the whole group.
- **Folders** — a slim strip of folder chips on the rail's left edge. Double-click
  it to slide it out; it folds away on its own when the pointer leaves the rail.
  Pointing at it does nothing, so a single click on a chip opens that folder and a
  tab dragged onto a folded chip still files. Each chip shows one folder's
  tabs; drag a tab (or a whole group) onto a chip to file it. A chip's corner
  dot says what is inside: needs you, working or finished — the loudest wins.
  Main is the folder every tab starts in, and a deleted folder's tabs fall back
  to it, so a folder can never hide a tab.
- **An awake switch** — bottom-right of the rail. On, the Mac keeps running
  with the lid closed (`pmset -a disablesleep 1`), and the switch glows so it
  is never on unnoticed. It needs root once: the first click shows the macOS
  password dialog and adds a sudoers rule for exactly those two commands (or
  run `bash bin/install-sleep-switch.sh`; `--uninstall` removes it).
- **Context and rate-limit meters** — per-session context fill, plus your
  5-hour and weekly windows and when they reset. All read from Claude Code's
  own status-line data, never inferred.
- **Skill previews** — browse and read every skill and slash command you own.
- Sessions survive `/quit`. If Claude Code exits, the tab stays and becomes a
  shell instead of disappearing.

## Install (macOS)

Requires [tmux](https://github.com/tmux/tmux) (`brew install tmux`), Node 20+,
and [Claude Code](https://claude.com/claude-code).

```sh
git clone https://github.com/oleg042/oneterm.git
cd oneterm
npm install
bash bin/install.sh          # LaunchAgent + /Applications/oneterm.app
node bin/install-hooks.mjs   # session-state hooks + status line
open http://localhost:7331
```

`bin/install-hooks.mjs` edits `~/.claude/settings.json`. It merges rather than
overwrites: other tools' hooks are preserved, your existing status line is
**wrapped, not replaced**, and one backup is taken before the first change.
`node bin/install-hooks.mjs --uninstall` puts everything back.

## Other platforms

**WSL** — close. The host is already portable; `bin/install.sh` is the
macOS-specific part (LaunchAgent and `.app` bundle). Replace it with any way of
keeping `node server.mjs` running, then open `localhost:7331` in Windows
Chrome. Note `node-pty` has no prebuilt Linux binary, so it compiles on install
— you need `build-essential` and `python3`.

**Native Windows** — a real piece of work, and the interesting open problem
here. Windows can do the terminal part (`node-pty` ships ConPTY builds). What
it has no answer for is tmux, which is the thing that keeps a session alive
when the host dies. That substrate would need replacing — most likely a
headless terminal daemon holding the buffers. PRs very welcome.

### Pointing an agent at this

If you are reading this as Claude Code and someone asked you to get oneterm
running on their machine: read `server.mjs` first — the header explains the
architecture and most non-obvious decisions are commented where they were
made. `bin/install.sh` is the part most likely to need changing. Run
`bash bin/reload.sh` after editing the host; it refuses to restart on a syntax
error and runs the full test gate first.

## Folders

Folders are names kept in `~/.oneterm/folders.json` (override the path with
`ONETERM_FOLDERS_FILE`); a tab's folder is its tmux option `@oneterm_folder`.
Main is "no folder", and every id the host hands back for it is `''`. The
registry and the tmux option are written by the host only, through these routes
(all `POST` except the last, on the host's own port):

- `/folder/new?name=` — add a folder, returns its id
- `/folder/rename?id=&name=` and `/folder/delete?id=`
- `/folder/reorder?id=&before=` — empty `before` puts it last
- `/file?ids=a,b&folder=<id|''>` — file tabs (or whole groups) into a folder;
  they land at the top of it. `/new` and `/branch` accept `folder=` too.
- `GET /sessions?folders=1` — `{sessions, folders}` in one read

The decisions (what a folder shows, where a filed tab lands, which dot a chip
wears) live in `folders.mjs`, which the page and the host both import, and are
covered by `test/folders.test.mjs`, `test/folderstore.test.mjs` and the
isolated-host `test/e2e-folders.mjs`. `?rail=0` hides the rail, folders
included. Design: `plan/tab-folders.md`.

## Development

```sh
bash bin/reload.sh      # check, test, restart the host (safe from inside a session)
node test/detect.test.mjs        # pane detection, against real captured panes
node test/agentstate.test.mjs    # the hook-vs-pane state machine
node test/branch.test.mjs        # branch labels, fork ids, rail placement
bash test/e2e-branch.sh          # /branch against the running host
node test/sleep.test.mjs         # the awake switch's pmset parsing and sudoers rule
bash test/e2e-sleep.sh           # /sleep against the running host (never changes it)
node test/install-hooks.test.mjs # settings.json merging
bash test/statusline.test.sh     # the status-line wrapper
bash test/hook-script.test.sh    # the hook script itself
bash test/e2e-hook.sh            # the whole chain, with a real Claude turn
```

`reload.sh` runs everything except the e2e test and refuses to restart if
anything fails.

**Detection is the fragile part.** Whether a session is "working" comes from
Claude Code's hooks first, its own registry entry (`~/.claude/sessions/<pid>.json`,
which stays "busy" while a background agent runs behind an idle prompt — the
one case the pane cannot show) second, and pattern-matching the pane third. The
rule that combines them is `decideWorking` in `agentstate.mjs`. The patterns
live in `detect.mjs` with a comment on each explaining the false positive it
exists to prevent, and `test/fixtures/*.pane` are real captured panes with
their expected verdict recorded in `test/expected.json`. If you change a
pattern, capture the pane that motivated it and add it as a fixture — several
of those fixtures exist because a plausible-looking change broke something
subtle.

## Licence

MIT. See [LICENSE](LICENSE).
