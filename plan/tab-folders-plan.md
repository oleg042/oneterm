# Tab Folders Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The rail gets lead-listing's folders: a 44px strip of folder chips that
slides out over the terminal, one folder's tabs in the list, drag a tab onto a chip
to file it, and a status dot on each chip for working, finished or needs-you tabs
hiding inside.

**Architecture:**
- **Pure decisions** in a new `folders.mjs` at the repo root, beside `groups.mjs`:
  ids, names, the registry, which tabs a folder shows, merging a folder's reorder
  back into the global order, filing, fallback choice, initial view, the dot
  rollup. Host and page import the same file; tests run the code that ships.
- **Storage:** a tab's folder is the tmux option `@oneterm_folder`. The folder
  list is `~/.oneterm/folders.json`, behind a small `folderstore.mjs` (atomic
  write, corrupt-file backup), held in memory by the host and written through.
- **Host:** `listSessions` reads the option; `/sessions?folders=1` returns
  `{sessions, folders}` from one read; `/file` and four `/folder/*` routes;
  `/new` and `/branch` set the folder inside their `layoutWrite`. `/reorder` is
  untouched.
- **Page:** strip + list as two overlay layers in a fixed 266px aside; every
  `groups.mjs` call gets the viewed folder's tabs only.

**Tech Stack:** Node 20 ESM, tmux, plain inline JS/CSS in `public/index.html`.
Tests are plain `node` scripts in the repo's `ok()` / `bad()` style, no framework.
Browser checks run on an isolated host with Playwright.

**Spec:** `plan/tab-folders.md` (approved 2026-12-03, architect-reviewed). Read it
first; it holds the reasoning and the look-and-behaviour table.

## Global Constraints

- **No commits until Oleg asks.** Every task ends with a checkpoint run, not a
  commit. Never `git add -A`: the working tree can hold other uncommitted work.
- **Never touch the real tabs.** Browser and e2e checks run on an isolated host:
  `mkdir -p /private/tmp/claude-501/<short>` FIRST, then
  `env -u TMUX TMUX_TMPDIR=/private/tmp/claude-501/<short> PORT=7332 ONETERM_FOLDERS_FILE=<tmpdir>/folders.json node server.mjs`.
  The tmux dir must be short (socket path limit ~104 chars). Before any
  `kill-server`, confirm the socket path is under that dir. The real host
  (launchd `com.oneterm.host`, port 7331) is restarted only at the end (Task 9).
- Folder id: `/^f[0-9a-z]{8,14}$/`. Name: at most 40 characters, whitespace
  collapsed, control characters and `|~|` removed, empty = refused. At most 40 folders.
  **`''` is Main** everywhere (folder, view, `/file?folder=`), as `''` is "no group".
  No folder, an unknown id or a garbage value means Main.
- Registry file `{"v":1,"folders":[{"id","name"}]}`, path from env
  `ONETERM_FOLDERS_FILE`, default `~/.oneterm/folders.json` (built from
  `process.env.HOME`, like `HOOK_FILE`).
- Layout, verbatim from the spec: aside 266px = 44px strip + 222px list. Expanded
  strip 168px; the list layer slides right 124px by animating `left`, 180ms
  `cubic-bezier(.4,0,.2,1)`; shadow `6px 0 24px rgba(0,0,0,.35)` only while out.
  Opens 60ms after the pointer enters the strip, or when x < 56px mid-drag. Folds
  240ms after the pointer leaves the whole aside; never mid-drag; never while a
  rename input, the context menu or the delete confirmation is open. Header 34px,
  chips 40px tall, icon slot 28px, folder glyph 24px, Main archive glyph 22px,
  name 13px clamped to 2 lines. Active: `--accent` icon and text only. Inactive:
  `--faint`. Drop hover: `--accent` at 12%. Source dims to 40% while dragged.
- Dot: the tab's own 7px dot, top-right of the icon slot (`top:-1px; right:-2px`
  to tune), 2px ring in `--rail`, 160ms scale-in, colours and animations as
  `.sess .d` (`--warn` + pinging rings, `--accent` breathe, `--ok` still). No dot for idle.
- Terminal never resizes or re-fits during expand/collapse. Page mutating routes are
  POST-only, behind the host's existing guard.
- Written for a person: no jargon in UI text. Names in the UI are rendered with
  `textContent`/`esc`, never `innerHTML` raw.

## Review Focus

Failure modes the spec implies that no happy-path test exercises (each has its
test in the task named):

1. **Corrupt, empty, array-rooted or huge `folders.json`** loads as an empty list
   and is kept as `folders.json.bad-<ts>` before the first overwrite. (Tasks 1, 3)
2. **A folder name with `|~|`, newlines, `<script>`, or 10 000 characters** cannot
   shift tmux rows (names never reach tmux), is clamped, and renders as text. (Tasks 1, 6)
3. **A tab whose `@oneterm_folder` points at a deleted folder** shows in Main; a
   `/file` to a deleted folder files in Main. (Tasks 2, 4)
4. **Stale second window:** its `/file` is recomputed on the host's current state,
   and cannot move tabs it did not name. (Task 4)
5. **The open tab is not in the viewed folder** (browsing, deleted folder, closed
   tab, `#id` link): the view and fallbacks never strand you on a terminal with a
   rail that silently shows something else. (Tasks 2, 5)

---

## File structure

| File | Responsibility |
|---|---|
| `folders.mjs` (new) | Pure: ids, names, registry ops, visibility, order merge, filing, fallback, initial view, rollup. |
| `folderstore.mjs` (new) | `createFolderStore(path, now?)`: load, get, atomic save, corrupt backup. |
| `test/folders.test.mjs`, `test/folderstore.test.mjs` (new) | Unit tests. |
| `test/e2e-folders.mjs` (new) | Self-contained: starts an isolated host, drives every route over HTTP. |
| `server.mjs` | Option read, store wiring, routes, `/new` `/branch`, static `/folders.mjs`, mutation sets. |
| `public/index.html` | Strip, chips, dot, flyout, drag, filtered list, view rules. |
| `README.md` | A short "Folders" section. |

---

### Task 1: Folders core (ids, names, registry operations)

**Files:** Create `folders.mjs`, `test/folders.test.mjs`.

**Interfaces — Produces** (all pure, no I/O):
- `FOLDER_ID` (RegExp), `validFolder(id): boolean`, `MAX_FOLDERS = 40`, `MAX_NAME = 40`
- `cleanName(raw): string`: `''` when nothing is left
- `newFolderId(live: string[], now = Date.now(), rand = Math.random): string`: valid, not in `live`, terminates even with a constant `rand`
- `parseRegistry(text: string|null|undefined): { folders: {id,name}[], corrupt: boolean }`: never throws; missing/empty text is `corrupt:false`; unparsable or array-rooted is `corrupt:true`; bad entries dropped, duplicate ids keep the first, more than `MAX_FOLDERS` truncated
- `serializeRegistry(folders): string`
- `addFolder(folders, name, now?, rand?): { folders, id } | null` (empty name or full list = null)
- `renameFolder(folders, id, name): folders | null` (unknown id or empty name = null)
- `deleteFolder(folders, id): folders` (unknown id: unchanged)
- `moveFolder(folders, id, beforeId: string|null): folders | null` (null `beforeId` = end; unknown id = null)

- [ ] **Step 1: Write the failing tests** in `test/folders.test.mjs`, header and `ok/bad/eq` helpers copied from `test/groups.test.mjs`. Cases: `validFolder` accepts `fk3j9a0zq1`, rejects `Fk3j9a0zq1`, `g12345678`, `f123`, `f12345678|~|x`, `null`, `''`; `cleanName(' My  work\n')` is `'My work'`, `cleanName('a|~|b')` has no `|~|`, a 10 000-char name is 40 chars, `'   '` is `''`, `<b>x</b>` is kept (escaped at render); `newFolderId` valid and avoids a `live` entry even when `rand` is constant; `parseRegistry` for valid, `null`, `''`, `'{'`, `'[]'`, a bad-id entry, a duplicate id, 60 entries, extra keys; `serializeRegistry` round-trips; `addFolder` (empty name, full list), `renameFolder`, `deleteFolder` (unknown id), `moveFolder` (to end, before itself, unknown ids).
- [ ] **Step 2: Run** `node test/folders.test.mjs`. Expected: FAIL, cannot import `../folders.mjs`.
- [ ] **Step 3: Implement** the signatures above in `folders.mjs`. Header comment states what the module is and that page, host and tests share it (as `groups.mjs` does).
- [ ] **Step 4: Run** `node test/folders.test.mjs`. Expected: all pass.

### Task 2: Folders layout half (visibility, merge, filing, fallback, view, rollup)

**Files:** Modify `folders.mjs`, `test/folders.test.mjs`.

**Interfaces — Consumes:** Task 1; `railItems`, `validGroup` from `./groups.mjs`.
A "session" here is `{ id, group, folder }` (extra fields ride along).
**Produces:**
- `folderOf(s, folders): string`: the id if it is in `folders`, else `''`
- `visibleTabs(sessions, folders, viewed: string): session[]`: viewed folder's tabs in input order; `''` includes unknown-folder tabs
- `spliceVisibleOrder(all: session[], visibleIds: string[]): string[] | null`: the full id list where the visible tabs keep the same set of positions, permuted into `visibleIds` order; `null` if `visibleIds` names an id that is not a tab of `all`, or names one twice. A subset is allowed: the named tabs are permuted among their own positions and every other tab stays put. The caller says which tabs are visible by passing `visibleIds`' members; positions are those of `all` entries whose id is in `visibleIds`
- `fileTabs(sessions, folders, ids: string[], folder: string): { ids: string[], groups: string[], folder: string } | null`: full order, parallel groups (`''` = none), the destination (`''` Main). Rules from the spec's Filing paragraph: a malformed `folder` or an unknown tab id is `null`; a well-formed id not in `folders` is Main; if every named tab is already there, `null`; the moved set keeps its group only when it is exactly one whole group, otherwise every moved tab is ungrouped; groups left with one tab (counted per folder) are cleared; the moved block lands before the destination's first tab (Main's first tab for Main), or at the first moved tab's old position when the destination is empty
- `pickFallback(sessions, folders, viewed, goneId): { id: string, folder: string } | null`: first remaining tab of the viewed folder, else first remaining overall (its folder becomes the view), else `null`
- `initialView({ link, saved, open }, folders): string`: candidates in that order; `null`/`undefined` are absent; `''` is Main and always valid; an id must be in `folders`; none = `''`
- `rollup(sessions, folders, stateOf: s => 'wait'|'busy'|'done'|''): Map<string, { wait, busy, done, total, top }>`: keyed by folder id and `''`; `top` the loudest (wait > busy > done) or `''`
- `dotTitle(name: string, c): string`: `oneterm · 1 needs you · 2 working · 1 finished` style, zero counts omitted, no counts = the name alone

- [ ] **Step 1: Write the failing tests** (append to `test/folders.test.mjs`):
  - `folderOf`: existing id, unknown id, `null`, garbage all give the right answer.
  - `visibleTabs` with tabs `a1(A) b1(B) m1() x1(unknown) a2(A)`: A gives `a1,a2`; Main gives `m1,x1`.
  - `spliceVisibleOrder([a1,b1,a2,b2,a3], ['a3','a1','a2'])` is `a3,b1,a1,b2,a2`; an unknown or repeated id is `null`; B's tabs are never moved.
  - `fileTabs`: (1) a single member of a 3-tab group filed elsewhere lands first in the destination ungrouped and the other two keep their group; (2) a 2-tab group's remaining member is cleared; (3) filing into an empty folder keeps the tab's position; (4) a whole group moves as a block, keeps its id and order, lands before the destination's first tab; (5) two of three members named: both ungrouped; (6) `fileTabs` into a folder missing from the registry files in Main; (7) malformed folder id is `null`; (8) unknown tab id is `null`; (9) already there is `null`; (10) after any success, `railItems(visibleTabs(result, folders, dest))` never has a group whose members aren't consecutive in that list, and no group of one.
  - `pickFallback`, `initialView` (link beats saved; stale saved skips to open; all absent is `''`), `rollup` (wait+busy+done is `wait`; busy only is `busy`; idle only has `top ''`; unknown-folder tabs count in `''`), `dotTitle` text exactly as above.
- [ ] **Step 2: Run** `node test/folders.test.mjs`. Expected: FAIL on the new cases.
- [ ] **Step 3: Implement** the signatures above. `fileTabs` builds the new full order and the parallel groups; it reuses `railItems` only to recognise "exactly one whole group".
- [ ] **Step 4: Run** `node test/folders.test.mjs`. Expected: all pass. Checkpoint: `node test/groups.test.mjs` still passes.

### Task 3: The folder store

**Files:** Create `folderstore.mjs`, `test/folderstore.test.mjs`.

**Interfaces — Consumes:** `parseRegistry`, `serializeRegistry` (Task 1).
**Produces:** `createFolderStore(path: string, now = Date.now): { load(): Promise<folders>, get(): folders, save(folders): Promise<void> }`. `load` reads once, never throws, remembers `corrupt`. `save` creates the directory, writes `<path>.tmp` then renames over `path`, and on the first save after a corrupt load first renames the bad file to `<path>.bad-<now()>` (once only). `get` returns the in-memory list.

- [ ] **Step 1: Failing tests** (`mkdtemp`): missing file loads `[]`; save then a new store's `load` round-trips; no `.tmp` is left; missing directory is created; a corrupt file loads `[]`, the first `save` leaves exactly one `*.bad-*` copy with the old bytes and a valid new file, a second `save` adds none; a huge array-rooted file loads `[]`.
- [ ] **Step 2: Run** `node test/folderstore.test.mjs`. Expected: FAIL, cannot import.
- [ ] **Step 3: Implement** `createFolderStore`.
- [ ] **Step 4: Run.** Expected: all pass.

### Task 4: Host: option, routes, `/new`, `/branch`

**Files:** Modify `server.mjs` (`listSessions` ~81; `createSession` ~693; `LAYOUT_MUTATIONS` ~399; `sessionsCached` ~377; `/sessions` ~1109; `/reorder` ~1235 untouched; `MUTATIONS` ~1080; `/new` ~1296; `/branch` ~1396; static route ~1438). Create `test/e2e-folders.mjs`.

**Interfaces — Consumes:** Tasks 1–3, `layoutWrite`, `validGroup`, `branchGroup`.
**Produces (HTTP):**
- `listSessions()` rows gain `folder: string|null` (valid id or `null`), from a 14th field `#{@oneterm_folder}`; `FIELDS` becomes 14.
- `GET /sessions` unchanged (array). `GET /sessions?folders=1` returns `{ sessions, folders }` from the one `sessionsCached` read; the folders list is captured inside it, after `await layoutBusy`, and never cached apart from the sessions.
- `POST /folder/new?name=` returns `{ id }`; 400 `bad_name`, 409 `too_many`. `POST /folder/rename?id=&name=`; `POST /folder/delete?id=` (inside one `layoutWrite`: unset `@oneterm_folder` on its tabs, then remove it; unknown id is a no-op `{ok:true}`); `POST /folder/reorder?id=&before=` (`before` empty = end). All write through `store.save`.
- `POST /file?ids=a,b&folder=` returns `{ ok: true }`; 400 `bad_folder` for a malformed id, 409 `no_such_tab`; computes with `fileTabs` on a fresh `listSessions()` inside `layoutWrite`, then `writeOrder(result.ids)`, then sets/unsets `@oneterm_group` and `@oneterm_folder` only on tabs whose value changed.
- `POST /new?...&folder=` sets the folder for the new tab inside the `layoutWrite` that makes it (no folder or an unknown well-formed id = Main; malformed = 400 `bad_folder` before anything is created). `POST /branch` copies the parent's folder and runs `branchGroup(parent, listOfParentsFolder)`.
- Env `ONETERM_FOLDERS_FILE`; `GET /folders.mjs` is served like `/groups.mjs`. Every new POST route is in `MUTATIONS` and `LAYOUT_MUTATIONS`.

- [ ] **Step 1: Write `test/e2e-folders.mjs` (failing).** It creates its own `mkdir`'d short tmux dir and temp folders file, spawns `server.mjs` on a free port with the isolation env above, waits on `/health`, and kills only that child and its own tmux server (path checked) on exit. Assertions, each named: plain `/sessions` is an array and `?folders=1` an object; every new route answers 405 to GET; create a folder, `/new` three shell tabs (`folder=` set on one, absent on one, malformed `400`); `/file` moves one tab, the sessions list shows `folder` and the new order, group cleared; a 3-tab group filed as a block keeps its group; `/file` to a well-formed id that was deleted lands in Main; `/file` with a malformed id writes nothing; `/file` naming an unknown tab writes nothing; a **stale second window**: send `/file` for tab X from a "page" that never saw tab Y's move and check Y did not move back; `/folder/delete` returns its tabs to Main and `sessions` shows no leftover folder id in the same read; `/branch` of a tab in folder A lands in A, and with a tab of folder B interleaved globally between the parent and its group sibling the branch still joins the group; folder rename with `|~|` and a 10 000-char name leaves the sessions list intact; restart the host on the same file and the folders are still there; a corrupt file at start leaves `folders: []` and a `.bad-*` copy after the first create.
- [ ] **Step 2: Run** `node test/e2e-folders.mjs`. Expected: FAIL on the first new-route assertion.
- [ ] **Step 3: Implement** the host changes above. Load the store at boot (`await store.load()` before listen). Write the routes next to `/reorder`, in its style. `fileTabs` and the store are the only logic; the routes are glue.
- [ ] **Step 4: Run** `node test/e2e-folders.mjs` and `node test/groups.test.mjs` and `bash test/e2e-branch.sh` if it runs without a real tmux (it uses its own; skip with a note if it needs the real one). Expected: pass.

### Task 5: Page data flow and view rules (no strip yet)

**Files:** Modify `public/index.html` (`refresh` ~1349; `paintRail` ~1505; `newSession` ~1705; `branchSession` ~1715; `switchTo` ~1699; socket-close handler ~726; startup ~2400; `sig` ~1417).

**Interfaces — Consumes:** `folders.mjs`. **Produces (page globals):**
- `let F = null` loaded like `G` (`import('/folders.mjs')`, retried, rail unchanged while null), `let folders = []`, `let viewed = ''`.
- `visible(): session[]`: `F ? F.visibleTabs(sessions, folders, viewed) : sessions`.
- `setView(id: string)`: writes `sessionStorage['oneterm-folder']` and `localStorage['oneterm-active-folder']`, repaints.
- `fallbackAfter(goneId): string|null`: `F.pickFallback`, sets the view to the result's folder; used by `refresh` (open tab vanished), the socket-close handler (session ended) and startup.

- [ ] **Step 1: Change the data flow.** `refresh` asks `/sessions?folders=1`, accepts an array too (`Array.isArray(r) ? r : r.sessions`), stores `folders`; `sig` gains `s.folder` and the folder list's ids and names. Not yet visible: this task proves nothing breaks.
- [ ] **Step 2: Filter the rail.** `paintRail` draws `visible()`; every `G.*` call and the drag code's `rows` are given `visible()` instead of `sessions` (`beginDrag`, `dropGrouped`, `endGroupDrag`, `applyDrop` keeps hidden tabs in `sessions`, and the optimistic plain drop merges with `F.spliceVisibleOrder(sessions, visibleIds)` and sends the full ids).
- [ ] **Step 3: View rules.** First view = `F.initialView({link: folder of sessionFromHash(), saved: sessionStorage then localStorage, open: folder of the remembered open tab}, folders)` once the first `/sessions?folders=1` has arrived. `switchTo(id)` to a tab outside `viewed` calls `setView` to its folder (a jump); the `hashchange` handler goes through `switchTo`. A viewed folder missing from `folders` snaps to `''`. `newSession` sends `&folder=<viewed>`; `branchSession` needs nothing (host inherits).
- [ ] **Step 4: Replace the three fallbacks** with `fallbackAfter`.
- [ ] **Step 5: Verify** on an isolated host in Playwright. Make folder A, tabs in A and Main via `curl` to the isolated port. Checks: with `viewed` set by `evaluate` to A's id, the list shows only A's tabs; a poll does not undo it; `#<id of a Main tab>` on a fresh load puts the view on Main; ending the open tab lands on a tab in the viewed folder; deleting the viewed folder by `curl` snaps the view to Main on the next poll; the plain rail with `folders` empty looks and behaves as before (compare a screenshot to the real rail).

### Task 6: The strip: layout, chips, flyout

**Files:** Modify `public/index.html` (rail CSS ~71–240, aside markup ~467–490).

**Interfaces — Consumes:** Task 5 globals. **Produces:** `<nav id="strip" aria-label="Folders">` with `.chip` buttons (`aria-current` on the viewed one), `paintStrip()`, `stripOpen(): boolean`, `openStrip()`, `closeStrip()`.

- [ ] **Step 1: Layout.** The `aside` rule is shared with `aside.doc`, so scope the new rules to the rail's own id/class. Rail: 266px, `overflow:visible`, `z-index:1`; `.stack{position:relative;z-index:0}`. Inside it: brand row and foot full width; between them the two absolute layers, strip (44px, `overflow-y:auto`, scrollbar hidden) and list (`left:44px`, 222px). Expanded: strip 168px, list `left:168px` (the 124px slide) with the shadow. Check `aside.doc` is unchanged.
- [ ] **Step 2: Chips.** Main (archive glyph) and one per folder (24px outline folder with the first letter inside, via `textContent`), 40px tall, 28px icon slot, name 13px two-line clamp when expanded, native `title` when collapsed, `--accent`/`--faint` colouring, header row 34px (blank collapsed; "FOLDERS" and `New +` expanded). Clicking a chip calls `setView` and never changes the open tab; the empty-folder hint "No tabs here yet — drag some in." shows in an empty list.
- [ ] **Step 3: Timers.** `pointerenter` on the strip → 60ms → `openStrip`; `pointerleave` on the whole rail → 240ms → `closeStrip`; re-entering cancels; a guard `stripHeld()` (rename, menu, confirmation, mid-drag) blocks folding and a fold deferred by it runs when it clears if the pointer is outside.
- [ ] **Step 4: Verify** in Playwright on the isolated host. Measure `#term`'s box before, during and after expand and collapse: identical. Wrap the page's `fit` call counter and show it does not tick during the animation. Timing: time from pointer-enter to the expanded class ≈ 60ms, and leave to collapsed ≈ 240ms (±30ms); leaving the strip into the list does not fold. Open the docs pane under 1180px wide over the rail and over the open flyout: neither covers or clips the other wrongly. Take a screenshot of collapsed and expanded in light and dark and compare against lead-listing's running app.

### Task 7: Managing folders (create, rename, delete, reorder)

**Files:** Modify `public/index.html`.

**Interfaces — Consumes:** Task 4 routes, Task 6 strip. **Produces:** `newFolder()`, `startFolderRename(chip, f)`, `openFolderMenu(e, f)`, `confirmDeleteFolder(f)`.

- [ ] **Step 1: Create / rename.** `New +` posts `/folder/new?name=New%20folder`, opens the strip and enters rename on the new chip. Double-click or menu "Rename" does the same. Enter/blur commits (`/folder/rename`), Esc cancels, empty is ignored. Sets `renaming = true` for the input's life so `refresh` and `paintRail` skip, and clears it on every exit path.
- [ ] **Step 2: Menu and delete.** Right-click shows Rename / Delete (`--err`). Delete opens the confirmation (outside the list layer, with the other scrims): "Delete folder “X”? Its N tabs will move back to Main. No tab is closed." or "This folder is empty." Confirm posts `/folder/delete` and snaps the view to Main if it was open. Clicking away or Esc closes the menu.
- [ ] **Step 3: Verify** in Playwright: create → name typed → reload shows it; rename; delete with a tab inside (tab appears in Main, not closed); delete the viewed folder (view snaps to Main); a rename left open while the pointer leaves does NOT fold the strip and the next poll still runs (`activity` keeps updating); names `a|~|b`, `<img src=x onerror=1>` and a 300-char string render as plain clamped text; same thing from a second Playwright page: the first page's rail updates within a poll.

### Task 8: The status dot

**Files:** Modify `public/index.html` (CSS beside `.sess .d` ~100–135; `paintStrip`).

**Interfaces — Consumes:** `F.rollup`, `F.dotTitle`, the page's `stateOf`. **Produces:** `.chip .dot.wait|.busy|.done`.

- [ ] **Step 1: Draw it.** In `paintStrip`, `F.rollup(sessions, folders, stateOf)` once per paint; each chip with `top !== ''` gets `<i class="dot ...">` at the icon slot's top-right with the cut-out ring; the collapsed `title` is `F.dotTitle(name, counts)`. Reuse the keyframes already defined (`pulseDot`, `ping`, the breathe); ping rings scaled to stay inside the 44px strip; 160ms scale-in; colour crossfade with `--sp`/`--ease`. It repaints on the same signature as the rail, so a state change repaints the strip too (the strip's input is in `sig`).
- [ ] **Step 2: Edge hint.** When chips overflow the strip, the loudest state among chips scrolled out of sight shows as a small dot pinned to that edge, recomputed on scroll.
- [ ] **Step 3: Verify** in Playwright with the sessions payload stubbed (wrap `api` so `/sessions?folders=1` returns hand-set `working`/`waiting` and `doneUnseen` states): all four dot states (none, working, finished, needs-you) on Main, a folder and the viewed chip, collapsed and expanded, light and dark, screenshot each; rings not clipped; a tab finishing in an unviewed folder lights its chip and chimes (the chime counter in `activity` increments) and the browser-tab title still counts it; with 20 folders a needs-you chip scrolled out of view shows the edge dot.

### Task 9: Drag, filing and the finish

**Files:** Modify `public/index.html` (`beginDrag`, `onDragMove`, `endDrag`, `beginGroupDrag`, `groupMove`, `endGroupDrag`, `holdPointer`), `README.md`.

**Interfaces — Consumes:** `F.fileTabs`, `F.spliceVisibleOrder`, `POST /file`, `POST /folder/reorder`, `drag`/`holdPointer`. **Produces:** `chipAt(x, y): string|null` (folder id, `''` for Main, `null` for none).

- [ ] **Step 1: Ghost and strip hit-test.** The held row follows the pointer in both axes (`translate(dx,dy)`). While the pointer is over the strip (x within the strip's current width) the reorder gap freezes at its last position over the list and a chip under the pointer (`chipAt`) takes the drop-hover fill; the strip opens when x < 56 and never folds mid-drag. Hold-to-group does not arm over the strip (`trackHold` disarms there).
- [ ] **Step 2: Release.** Over a chip other than the viewed one: `F.fileTabs` result is painted optimistically (other folders' tabs stay in `sessions`), then `writeLayout('/file?ids=...&folder=...')`. A group dragged by its line files all members. Over the strip but off a chip, or on the viewed folder's chip: nothing changes and the row returns. Over the list: today's reorder, now via the visible list and `spliceVisibleOrder`.
- [ ] **Step 3: Folder chip reorder.** Dragging a non-Main chip uses the same `drag` object (`kind: 'folder'`) and `holdPointer`, a ghost follows the pointer, the source dims to 40%, Main is pinned, release posts `/folder/reorder`; `refresh`/`paintRail` skip while it is held (the existing `drag` guard). A lost release (pointer up outside the window or `e.buttons === 0`) ends it as `onDragMove` already does for tabs.
- [ ] **Step 4: Verify** in Playwright on the isolated host: drag a tab onto a chip (it leaves the list, appears at the top of the target folder, survives a reload); drag a group by its line onto a chip (all members move, group intact); drag a member of a group onto a chip (the rest of the group stays grouped, or dissolves if one is left); release over the strip off a chip (nothing changes); a folder reorder survives a reload; no group in any folder is ever split after a sequence of 10 random drops (script it and check `railItems` per folder); the poll never repaints mid-press.
- [ ] **Step 5: README and full check.** Add a short "Folders" section to `README.md` (what they are, the three routes' shapes, the file and its env override, `?rail=0` hides them). Run `node test/folders.test.mjs && node test/folderstore.test.mjs && node test/groups.test.mjs && node test/e2e-folders.mjs && node test/detect.test.mjs && node test/agentstate.test.mjs` (the changed code's neighbours, not the whole suite). Expected: all pass.
- [ ] **Step 6: Side by side** with the running lead-listing app: timings, chip look, expand and collapse. Fix any difference found, or record it in the spec as a deliberate one.
- [ ] **Step 7: Review.** One fresh reviewer (Agent, `model: "opus"`, `effort: "high"`) reads the branch's diff against `plan/tab-folders.md`. Fix every real finding.
- [ ] **Step 8: Hand over.** Tell Oleg what to look at. Restart the real host (`launchctl kickstart -k gui/$(id -u)/com.oneterm.host`) only after the isolated checks pass, and say so, because open tabs briefly reconnect.
