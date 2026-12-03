# oneterm — folders in the rail

Written 2026-12-03. Status: design, builder-checked, senior-architect-reviewed
(six must-fix findings and the should-fix list folded in below), **approved
2026-12-03**: Oleg handed the approval to me ("go, you do the approval and review
with the senior architect, and build it"), and it was given after that review.
**Built 2026-12-03** (plan: `plan/tab-folders-plan.md`; unit, store and isolated-host
tests green). Where the build differs from what is written below, the "Calls I made"
list at the end says so (items 17 to 21).

**Superseded 2026-12-03 (visual layer only): the thin 32px strip.** After the build Oleg
asked for a thinner rail and picked "Tile, thin 32" from a design pass. Wherever the
sections below give the old geometry, read this instead: strip 32px folded and 148px open
(was 44 / 168), rail 254px (was 266), the list stays 222px and is pushed 116px when the
strip opens, chips 32px tall with a 6px radius and a 20px icon slot (was 40 / 8 / 28),
chip dot 6px (was 7). Icons are a rounded tile: Main wears four dots, a folder wears its
first letter (the old archive-box and outline-folder glyphs are gone). **There is no
strip header any more** ("FOLDERS" and "New +" were removed): the "New folder" row is
the last row of the open strip, after the last chip, and does not exist when folded.
It is a sibling of `#chips`, not a child, because `paintStrip` deletes strangers from
`#chips` and the drag math reads every child as a chip. **Motion:** only the yellow
needs-you dot pulses; working (orange) and finished (green) are still, on chips and tabs.
Behaviour, routes and the data model are unchanged. A Hairline variant (letter over a
short line, no box) was built next; Oleg tried Tile first, then asked for Hairline, which is
what the page wears now: no box, Main is an asterisk, a folder is its first letter (12.4px,
weight 500) over a 9px line that is quiet (45%) until the folder is the one being viewed.
The New row is a plus over the same quiet line. Geometry, dots and motion are as above.
**Hairline is the one we kept.** The Tile look is saved to swap back: snippets in
`plan/tab-folders-tile-icons.md` and an apply-able patch, `plan/tab-folders-tile-icons.patch`.

**Superseded 2026-12-03 (opening): double-click only.** Oleg asked that the strip stop opening
on hover. Wherever the sections below say it opens when the pointer enters it, or when a drag
heads for the left edge, read this instead: **the strip opens only on a double-click** on it (a
chip, or the empty part of the strip). Pointing at it, and dragging over it, never open it. A
single click on a chip still selects that folder, and a tab or group dragged onto a *folded*
chip still highlights it and files there (`chipAt` reads the strip's rect, whatever its width),
and so does a folder chip being reordered. **Folding is unchanged**: 240ms after the pointer
leaves the whole rail, deferred while a drag, a rename, the folder menu or a delete
confirmation holds it. A folder chip's own double-click renames only once the strip is open, so
on a folded strip the first double-click opens it and the next one renames. Things that need
the open strip on purpose (New folder, Rename from the menu) still open it themselves. The
60ms open timer, the pointer-x drag auto-open and `stripSoon` are gone.

**Source of the behaviour:** lead-listing-app's sidebar folders. Read from the
code that ships there (`src/components/sidebar/FolderRail.tsx`, `FolderChip.tsx`,
and the folder block of `src/components/Sidebar.tsx`), not from its 2026-07-10
spec, because eight "fix(folders)" commits changed the spec's behaviour after
it was written. Where they differ, this document follows the code and says so.

---

## What it is for

Every tab sits in one list. With a dozen or two open it is distracting and keeps
piling up. Oleg: "I wanna be able to organize tabs into folders so that all tabs
don't sit on one panel. Smart and minimalistic. I want to literally copy how it
works from lead listing app." Then: "Drag, small folder tab on the left that's
collapsible", and "make it exactly the same, auto collapse and so on".

So: a thin strip of folder chips on the left of the rail. You see only the tabs
of the folder you are in. You drag a tab onto a chip to file it. The strip
slides out when you reach for it and folds away when you leave.

**Success:** with no instructions, someone can make a folder, drag tabs in,
leave the strip folded to get the room back, and trust it is all still there
after a reload. And a tab that finishes or asks for input inside a folder you
are not looking at still gets noticed.

## Goals, non-goals, anti-goals

Goals
- Behaviour and look match lead listing: the table below is the contract.
- The terminal never changes size when the strip expands or collapses.
- A hidden tab that needs you or has finished is visible from the strip.

Non-goals (all as in lead listing, plus the ones Oleg ruled out)
- Nested folders. A tab in two folders. Folder colours or emoji.
- A strip that pins open and pushes the terminal. (Lead listing declined this too.)
- Auto-filing by project directory. Offered, and Oleg chose "lands in the folder
  you're viewing".
- Selecting several tabs and dragging them together.

Anti-goals (a failure even if it technically works)
- Anything that makes the terminal re-fit while the strip animates.
- A folder hiding a tab that is waiting on Oleg with no sign of it.
- A folder system that needs a tooltip to explain it.

## Approaches considered

1. **Strip + selected folder, with a flyout (chosen).** Lead listing's design:
   44px strip of chips, click one and the list shows that folder's tabs, hover
   and the strip slides out over the terminal. It is what Oleg asked for, and the
   flyout is an overlay, so the terminal is never resized.
2. **Collapsible headers inside the one list** (an accordion). Rejected: it is
   still one panel with everything in it, which is the complaint, and it is not
   what lead listing does.
3. **A tab bar across the top, or a window per folder.** Rejected: it is a
   different thing from what was asked for, and it costs terminal height.

Two build choices under approach 1, both my calls:
- **Drag:** extend oneterm's own pointer drag (`beginDrag` / `onDragMove` /
  `groups.mjs`). No drag library, because the page is vanilla JS and the drag
  rules are already a pure, tested module. A library would replace working code.
- **Storage:** a tab's folder in a tmux option, like everything else about a tab; the folder list in a file, so folders outlive their tabs. See Data.

## The model

- **F1 Partition.** Every tab is in exactly one folder. No folder, or an id that
  is not in the registry, means **Main**. A folder can never hide a tab by
  dangling.
- **F2 Main is virtual and permanent.** First chip, always there, cannot be
  renamed, deleted or reordered.
- **F3 Deleting a folder never closes a tab.** Its tabs go back to Main.
- **F4** Folder names need not be unique. The id is the identity.
- **F5 Groups live inside a folder.** A branch group never spans two folders.
  A branch opens in its parent's folder. Dropping one member of a group on a
  chip moves that tab and takes it out of the group (a group of one dissolves,
  as `resolveDrop` already settles it). Dragging a group by its line onto a chip
  moves every member.
- **F6 Browser state only:** the folder being viewed, and whether the strip is
  out. Both belong to the browser window, not the host.
- **F7 New tabs** open in the folder being viewed. The page passes that folder
  when it asks the host for a tab. A caller that does not say (a script posting
  to `/new`) gets Main.

## Data (my calls)

- **On a tab:** tmux user option `@oneterm_folder`, a folder id, next to
  `@oneterm_group`. Validated with an exact pattern before it reaches tmux, the
  way `GROUP_ID` is. The session JSON gains `folder` (string or null).
- **The folder list** (ids, names, order): a JSON file, `~/.oneterm/folders.json`,
  next to the `agent-state.json` and `drops/` the host already keeps there.
  Validated on read (missing, corrupt or partly valid loads as what is valid and
  never throws), written atomically (temp file, then rename), and inside the same
  `layoutWrite` as the tab changes it goes with.
  *Why not a tmux option (found by the builder check):* a tmux server option dies
  with the tmux server, and the host deliberately never starts one. So closing the
  last tab, or a reboot, would wipe every folder, and making a folder with no tab
  open would have nowhere to go. A folder is something you made. It should
  outlive its tabs.
  The path can be overridden by an environment variable, so an isolated test host
  (second host, own port, own tmux) never touches the real list. Names stay in
  the file and never reach a tmux row, so there is no delimiter to forge.
- **A tab's folder** is still `@oneterm_folder` on the tab, so it dies with the
  tab like everything else about a tab. After a reboot, Resume brings a
  conversation back into the folder being viewed (F7), and the folders themselves
  are still there.
- **Order:** no new scheme. `@oneterm_order` stays global. A folder's tabs are
  shown in their relative global order.
- **Groups and drags work on the viewed folder's tabs, never the whole list
  (architect, must-fix #1 and #2).** A branch group is a run that is contiguous in
  the list `groups.mjs` is given. In the global order, tabs of different folders
  are interleaved, so a group can be contiguous within its folder and not
  globally. Two rules follow, and they are the heart of this design:
  1. **Page.** Every `groups.mjs` call that takes `sessions` (`railItems`,
     `memberMap`, `dropLayout`, `resolveDrop`, `resolveGroupMove`, and the drag
     code's `rows`) is given the *visible* list: the viewed folder's tabs, in
     their global order. `folders.mjs` has `spliceVisibleOrder(all, visibleIds)`:
     the folder's tabs keep the same set of global positions ("slots") and are
     permuted into them, so no other folder's tab ever moves. A drop inside a
     folder sends `/reorder?ids=<the FULL merged list>&groups=<full>` as today
     (otherwise `writeOrder` renumbers only a subset and hidden tabs keep clashing
     `@oneterm_order` values). The optimistic repaint keeps the other folders' tabs
     in `sessions`, so their chip dots do not vanish until the next poll.
  2. **Host.** `/branch` runs `branchGroup(parent, list)` on the parent's folder's
     tabs only, never the whole list; otherwise a tab of another folder sitting
     globally between two members makes the parent look like a run of one and
     pulls it out of its group.
- **Filing (drop on a chip, or `/file`) — one pure function, `fileTabs`, in
  `folders.mjs`, used by the page for the optimistic paint and by the host for the
  write, so they cannot differ.** A single tab leaves its group (a group left with
  one tab dissolves) and lands at the **top** of the destination folder, where a
  new tab lands today: its global position moves to just before that folder's
  first tab, or stays where it is if the folder is empty. A whole group dragged by
  its line moves as one block the same way and keeps its id. Either way the moved
  tabs end up outside every group of the destination folder, so a group there is
  never split.
- **Branch ids across folders:** group ids are minted against the visible list,
  so the colour balance is per folder. The random suffix keeps ids unique
  between folders in practice, and a collision would only mean two runs share
  a colour in different folders.
- **How the page gets the folders (architect, must-fix):** `/sessions` today
  returns a bare array, and an open page does `for (const s of list)`. So plain
  `/sessions` stays exactly as it is. The page asks `/sessions?folders=1` and gets
  `{ sessions, folders }` from **one read, behind the same `layoutBusy` wait**, so
  the two can never disagree (a new folder's first tab would otherwise show in
  Main for a poll). The host holds the registry in memory and writes it through
  to the file; the file is read at boot.
- **Moving a tab between folders is its own route, `/file`, not a field on
  `/reorder` (architect, should-fix, adopted).** `/file?ids=a,b&folder=<id>`
  (`folder=` empty = Main). `/reorder` is left untouched, so a window working from
  a list 1.5s old can no longer send every tab's folder and undo another
  window's move. The host works out the result **on its own current state** with
  the same pure function the page uses for the optimistic paint
  (`folders.mjs`, see Filing). A well-formed folder id that no longer exists
  (deleted in another window) files the tabs in Main instead of refusing the
  drop. A malformed id or an unknown tab is refused before anything is written.
- **Folder routes:** `/folder/new`, `/folder/rename`, `/folder/delete`,
  `/folder/reorder`. Delete runs inside one `layoutWrite`, so tabs return to Main
  in the same step the folder disappears. `/file` and the four are added to
  `MUTATIONS` and `LAYOUT_MUTATIONS`, so the host's origin guard and the layout
  sequencing cover them.
- **`/new` and `/branch` set the folder inside the `layoutWrite` that creates the
  tab** (architect, should-fix, adopted), so no poll can see the tab without its
  folder. `/new` takes `folder=`; a caller that sends none gets Main. `/branch`
  copies the parent's folder.
- **Rule for the page's poll:** every folder write goes through the same
  `layoutSeq` / `layoutWriting` guard as a move today, so a poll that predates
  the write cannot flick a tab back.
- **A corrupt `folders.json` is kept (architect, should-fix, adopted).** If it
  cannot be parsed, the host loads an empty list and, before the first write,
  renames the bad file to `folders.json.bad-<timestamp>`, so the next write cannot
  silently erase folders that could not be read.

## The look and behaviour (the contract)

What lead listing's code does, with oneterm's own tokens. Colours come from the
page's theme variables (`--accent`, `--faint`, `--ink`, `--rail`, `--raise`,
`--ok`, `--warn`), never lead listing's hard-coded greys, because oneterm has a
light theme and a dark one.

| Piece | Behaviour |
|---|---|
| Layout | The aside is a fixed 266px: 44px strip + the tab list at its current 222px. Rows do not reflow (Oleg: ok). The brand row stays on top and the foot (meters, New session, Skills, Resume) stays at the bottom, both across the full width. The strip sits beside the list between them (my call). |
| Strip and list | Two absolutely positioned layers inside the fixed aside, so animating them never changes the terminal's box. Today the rail is `aside{flex:0 0 222px; overflow:hidden}`, which would clip the flyout at its own edge. So the rail becomes `overflow:visible` with its own stacking context (`z-index:1`), above the terminal and below the modal scrims. The terminal side is isolated with `.stack{position:relative;z-index:0}`: xterm's own layers use `z-index` 5 to 10 and `#term` has no stacking context, so without that they would compete with the flyout at page level (architect). The bare `aside` rule also matches the docs pane (`<aside class="doc">`), so the change is scoped to the rail, and checked against the docs-pane overlay (`z-index:8` under 1180px). The comment above that rule explains why a layout item's width must not be animated (the terminal re-fits every frame). The strip and list are overlays, so it should not apply, but it is the thing to verify. |
| Auto-expand | Pointer enters the strip, then 60ms, then the strip is 168px wide and the list has slid right by 124px over the terminal's left edge. The list layer animates `left`, as lead listing does. (There a transformed ancestor would trap fixed-position modals. Here the scrims live outside the rail, so it only matters if a modal is put inside the layer. The delete confirmation goes outside it, with the other scrims.) 180ms, `cubic-bezier(.4,0,.2,1)`. Shadow `6px 0 24px rgba(0,0,0,.35)` only while out. |
| Auto-collapse | Pointer leaves the whole aside, then 240ms, then it folds. Leaving the strip alone does not fold it (lead listing changed this after its spec). Re-entering cancels the pending fold. |
| During a drag | Hover does not fire mid-drag, so the strip opens when the pointer's x is under 56px. It never folds mid-drag. After the drop it folds once the pointer has left. The held row today moves only vertically (`translateY`), which would leave it about 124px right of the pointer once the strip is out. So it follows the pointer in both axes, and while the pointer is over the strip the reorder gap **freezes** at its last position over the list. Released over a chip: files the tab. Released over the strip but off a chip, or anywhere outside the list: nothing happens, the tab goes back (architect). A chip drag reuses the same `drag` object and `holdPointer`, so the 1.5s poll cannot rebuild the chips under a press (the frozen rail of 2026-10-05). |
| Chip | 40px tall in both states, so nothing jumps. 28px icon slot, constant. Folders: a 24px outline folder icon with the first letter inside it. Main: an archive glyph. Collapsed: native `title` tooltip. Expanded: name, 13px, clamped to two lines. |
| Active | Icon and text in `--accent`. No box, ring, fill or bar. Inactive: `--faint`. |
| Drop target | A dragged tab over a chip fills it with `--accent` at 12%. Dropping on the folder already being viewed does nothing. |
| Many folders | The chip column scrolls vertically (no visible scrollbar) once chips outrun the strip, about 12 at the default height. A needs-you, working or finished chip scrolled out of sight shows its loudest state as a small dot pinned to that edge of the strip, so a folder cannot hide a tab that is waiting on you (architect). |
| Strip header | 34px. Expanded: a small caps "FOLDERS" and `New +`. Collapsed: blank, same height. The first chip lines up with the first tab row. |
| Create | `New +` makes "New folder", opens the strip, and goes straight into rename. |
| Rename | Double-click the chip, or right-click then Rename. Enter or blur commits, Esc cancels, an empty name is ignored. The rail's existing "never repaint mid-edit" flag covers this input. **The strip never folds while a rename input, the right-click menu or the delete confirmation is open** (architect, must-fix #5): `refresh()` returns early while `renaming` is set, and a strip that folded under a focused input would leave it set for good with the poll stopped (no chimes, no dots) and typing going to the hidden input. After it commits or cancels, the strip folds if the pointer is already outside. |
| Delete | Right-click then Delete (in `--err`) opens a confirmation: "Delete folder “X”? Its N tabs will move back to Main. No tab is closed." or, if empty, "This folder is empty." Deleting the viewed folder snaps the view to Main. |
| Reorder folders | Drag a chip. Main is pinned. A ghost follows the pointer and the source dims to 40%. |
| Empty folder | A centred hint in the list: "No tabs here yet — drag some in." (In lead listing's spec, not in its shipped code. I would include it.) |
| Lost drag | If the pointer is released outside the window or focus is lost mid-drag, the drag ends cleanly (lead listing needed a fix for this). |

### Which folder you are viewing

Each browser window keeps its own view in `sessionStorage`, seeded from the last
folder used on this device (`localStorage`, `oneterm-active-folder`); every
switch writes both. So a reload keeps the window's own folder, a new window
starts where you last were, and two windows left on different folders do not
overwrite each other. (Lead listing keeps one value per device. oneterm expects
several windows open, see `claimChime`.)

On first load the view is, in this order: the folder of the tab a link names
(a `#id` in the address, which is also how a branch opened in a new browser tab
arrives), else the saved folder, else the folder of the open tab, else Main.
Without the first rule a link would land on a tab hidden by a stale saved folder
(architect, must-fix #4). It never re-anchors after that, and it ignores an empty
registry from the first poll so a saved folder is not thrown away before the list
arrives. A folder that disappears (deleted from another window) snaps the view
to Main.

**Browsing versus jumping (my call, flagged).** Clicking a chip is *browsing*.
It never changes the open tab and, exactly as in lead listing, the open tab is
simply not in the list while you look at another folder. No marker, no pinned
row: the terminal and the browser-tab title say which tab you are in. A *jump* to
a tab that is not in the viewed folder (command palette, a notification, a new
tab, a branch) switches the view to that tab's folder, so you are never sent to
a terminal with no trace in the list.

**A change of the address hash to another tab counts as a jump** (same rule: the
view follows the tab).

**Where the open tab disappears (architect, must-fix #3: there are three sites,
not one).** Today each falls back to the first tab overall, which would drop you
into another folder: `refresh()` when the open tab vanishes, the socket-close
handler for a session that exited (`index.html` ~734), and the startup default
(`sessions[0]`, ~2414). All three call one helper that picks the first tab of
the viewed folder, only if that folder is empty the first tab overall, and the
view follows it.

### The status dot on a chip

Oleg: "a small circle if there are any working, finished, or pending-request
tabs in the folder, like the ones on the tabs, in the top-right corner, built in
a really nice UI way."

- **What it says.** The loudest state among the folder's tabs, using the rail's
  own ranking from `stateOf()`: needs you (amber) over working (accent) over
  finished-and-unseen (green). The favicon already ranks them the same way.
  Nothing to say means no dot at all, not the hollow idle ring, so a quiet strip
  stays quiet.
- **Where it comes from.** The page's whole session list and its `activity` map,
  not drawn rows. Tabs in a folder you are not viewing are not drawn, but they
  are still in the list. No new data from the host.
- **Look.** The tab's own dot, reused: 7px, the same three states and
  animations. Working: filled `--accent`, the slow breathe. Finished: solid
  `--ok`, deliberately still. Needs you: `--warn` with two pinging rings.
  It sits on the top-right corner of the icon slot. A 2px cut-out ring in the
  strip's background colour (`--rail`) separates it from the folder outline.
  Nominal offset `top:-1px; right:-2px`, to be tuned against a mockup.
- **Motion.** A 160ms scale-in when it appears, and a colour crossfade between
  states, using the same `--sp` and `--ease` as the tab dots. The ping rings are
  scaled so they stay inside the 44px strip, which clips overflow. It must be
  checked that they are not cut off.
- **Same place in both states.** The icon slot does not move when the strip
  expands, so the dot does not either.
- **One rule, no special case.** It is shown on every chip, the viewed one and
  Main included. It does not get the tabs' 2px side bar: an active chip is
  colour only, and adding a bar would break that.
- **Tooltip.** The collapsed chip's `title` names the folder and the counts,
  e.g. "oneterm · 1 needs you · 2 working · 1 finished".
- **Chimes, title and favicon are untouched.** They already run off the whole
  session list (`refresh`, `paintTitle`, `paintFavicon`), so a tab in a hidden
  folder still chimes and still counts in the browser tab title.

## Where it touches the code

- `groups.mjs` is the model: a pure module that runs in the page and in tests.
  Add a sibling `folders.mjs`, test-first in `test/folders.test.mjs`: folder id
  validation, name cleaning, registry parse/serialise, "which tabs does this
  folder show", `spliceVisibleOrder`, `fileTabs`, the rollup of states into one
  dot (and its tooltip text), the fallback-tab choice, and where a drop lands on
  the chip column. The host serves it the way it serves `groups.mjs`
  (`server.mjs` static route, ~1438: a line for `/folders.mjs`).
- `server.mjs`: `listSessions` reads `@oneterm_folder`; the registry (memory plus
  file, boot read, corrupt-file backup); `/sessions?folders=1`; `/file` and the
  four `/folder/*` routes; `/new` and `/branch` set the folder inside their
  `layoutWrite`; `/branch` filters to the parent's folder before `branchGroup`;
  the mutation sets.
- `public/index.html`: the strip, the chips, the dot, the flyout and its
  stacking, the drag changes (visible list, two-axis ghost, strip hit-test in
  `onDragMove`, release rules), the filtered list, the one fallback helper, the
  viewed-folder rules, and `s.folder` in the poll's repaint signature (`sig` in
  `refresh` lists `s.group`, so it must list `s.folder` too or a folder change
  repaints nothing).
- Hold-to-group (a 300ms pause over a tab) must not arm while the pointer is
  over the strip.
- `body.norail` (`?rail=0`, the embedded tutor pane) hides the whole aside and so
  hides folders too. Nothing to do.
- Nothing in the repo is committed by this work until Oleg asks.

## How we will know it works

- **Unit:** the pure module, every branch. Including: `spliceVisibleOrder` leaves every other folder's tabs exactly where they were and `fileTabs` never leaves a group split or of one; a `/file` naming a folder that no longer exists files in Main; a missing or corrupt
  `folders.json` loads as an empty list; closing the open tab picks the viewed
  folder's first tab before any other; a tab whose folder id is unknown shows in Main; a delete returns every tab to Main; a group member drop
  leaves no group of one and no group split across folders; the rollup picks
  needs-you over working over finished and gives nothing for idle.
- **On an isolated host** (a second oneterm on its own tmux, so real tabs are
  never touched), driven in a browser:
  - the terminal's box is identical before, during and after expand and collapse,
    and `fit()` is not called by the animation;
  - 60ms in, 240ms out, folds only on leaving the aside, opens at x under 56 mid-drag;
  - create, rename, delete with a tab inside, reorder folders, drag a tab onto
    a chip, drag a group by its line onto a chip, reload and find it all as left;
  - all four dot states, in both themes, collapsed and expanded, with no clipping;
  - a tab finishing inside a folder that is not viewed lights that chip and chimes;
  - with the strip open: a dragged tab reaches a chip under the pointer, and a
    release over the strip but off a chip changes nothing;
  - a rename left open while the pointer leaves does not fold the strip and does
    not stop the poll;
  - a `#id` link to a tab in another folder opens on that folder; closing the open
    tab, and a session that exits, land in the viewed folder;
  - two windows: a move in one is not undone by the other's next move;
  - 20 folders scroll, and a needs-you chip scrolled out of sight shows at the edge;
  - the docs pane opened over a 266px rail under 1180px, and xterm's layers, do not
    cover or clip the flyout.
- **Side by side with lead listing:** done 2026-12-03 against its shipped source (`FolderRail.tsx`, `FolderChip.tsx`, `Sidebar.tsx`), not a running app (it needs its own env and database). Same: 44 to 168px strip, 180ms `cubic-bezier(.4,0,.2,1)`, 8px icon/name gap, open when the pointer is under x=56 mid-drag, 12% accent drop tint, 40% dim on a chip in hand. Different on purpose: oneterm has a light theme (the `--flyout` shadow is theme-aware), the status dot, the edge band, and the drag card (calls 17 to 21).

## Calls I made, for Oleg to check

1. Aside 266px: 44px strip + the 222px list unchanged. (Approved.)
2. The status dot on every chip. (Approved, and Oleg specified the look.)
3. New tabs land in the viewed folder. (Approved.)
4. The folder list is a file, `~/.oneterm/folders.json`, so folders outlive their tabs and a reboot. (Changed after the builder check; it was a tmux option.)
5. A jump to a hidden tab switches the viewed folder; clicking a chip never changes the open tab, and the open tab is not marked anywhere while you browse another folder.
6. Closing the open tab falls back to the first tab of the viewed folder, then to the first tab overall.
7. Each window remembers its own folder (`sessionStorage`), seeded from the last one used.
8. A script posting to `/new` with no folder gets Main.
9. Brand row and foot span the full 266px; the strip sits between them.
10. No dot for idle tabs; ranking is needs-you, working, finished (the rail's existing order).
11. The empty-folder hint is included although lead listing's code lacks it.
12. Filing a tab puts it at the top of the destination folder (where new tabs land).
13. Filing goes through its own `/file` route that the host recomputes on its own state; `/reorder` is untouched.
14. A `#id` link wins over the saved folder on first load, and a hash change is a jump.
15. The strip never folds while a rename, the menu or the confirmation is open.
16. Many folders scroll, with an edge dot for a hidden chip that has a state.
17. **A dragged tab or group over the strip becomes a small card, not the row itself.** The list clips its overflow, so a row dragged out of it would vanish at the list's edge. Over the strip the held row stays in place, dimmed to 35%, its reorder gap frozen, and a body-level card carrying its name (or the group's, with a count) follows the pointer below and to the right of it so the chip's own name stays readable. Filing happens only on a real release over a chip: a cancelled or lost release returns the row. (Deviation from "a ghost follows the pointer".)
18. A chip in hand is a fixed clone that keeps the grip point it was picked up at, and shows its name once the strip is out.
19. The edge dot is drawn as a faded band at the strip's edge with the dot centred on the icon column, because a bare dot there read as the neighbouring chip's own dot.
20. After review, the host protects the group rule itself: after every `/reorder` it dissolves any group that is split, spans two folders or is down to one tab (a window a moment behind can send an order that predates another window's filing), and deleting a folder moves its tabs to Main as one block above Main's first tab with their groups kept (`dissolveFolder`, `brokenGroups` in `folders.mjs`). `/branch` reads the parent's folder and group again under the layout lock.
21. A dragged tab or group released over the terminal (right of the rail) does nothing, and filing needs the chip under the release itself, not the one the last move saw. Mid-drag the strip opens only once a drag has started and is heading left, because a group's line sits at x 44 to 54, inside the 56px zone.

## Left to the builder

The exact registry file layout, the hit-test geometry for chips during a drag, how
the strip header lines up with the first tab row, the dot's final offset, the
keyboard path (chips are focusable with `aria-current` on the viewed one, inside
a `nav` labelled "Folders"), and how to fake tab states for the browser checks.
