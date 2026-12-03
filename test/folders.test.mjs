/* The pure half of folders: ids, names, the folder list and what it does to a
 * tab list. The page imports the same module from /folders.mjs and the host
 * imports it too, so this runs the decisions that ship on BOTH sides.
 *   node test/folders.test.mjs
 */
import { FOLDER_ID, validFolder, MAX_FOLDERS, MAX_NAME, cleanName, newFolderId,
         parseRegistry, serializeRegistry, addFolder, renameFolder, deleteFolder,
         moveFolder, folderOf, visibleTabs, spliceVisibleOrder, fileTabs, dissolveFolder, brokenGroups, pickFallback,
         initialView, rollup, dotTitle } from '../folders.mjs'
import { railItems } from '../groups.mjs'

let pass = 0, fail = 0
const ok  = m => { console.log(`  \x1b[32m✓\x1b[0m ${m}`); pass++ }
const bad = m => { console.log(`  \x1b[31m✗\x1b[0m ${m}`); fail++ }
const eq = (got, want, m) => JSON.stringify(got) === JSON.stringify(want)
  ? ok(m) : bad(`${m}\n      got  ${JSON.stringify(got)}\n      want ${JSON.stringify(want)}`)

const F = (id, name = id) => ({ id, name })
const A = 'faaaaaaaa1', B = 'fbbbbbbbb2', C = 'fcccccccc3'
const NOW = Date.UTC(2026, 11, 3), R0 = () => 0

console.log('\noneterm folders\n')

// ── ids ─────────────────────────────────────────────────────────────────────
validFolder('fk3j9a0zq1') && validFolder('f' + 'a'.repeat(14)) && validFolder('f' + 'a'.repeat(8))
  && !validFolder('Fk3j9a0zq1') && !validFolder('g12345678') && !validFolder('f123')
  && !validFolder('f' + 'a'.repeat(15)) && !validFolder('f12345678|~|x')
  && !validFolder('f12345678\n') && !validFolder(null) && !validFolder('') && !validFolder(undefined)
  ? ok('FOLDER_ID takes the minted shape and nothing looser')
  : bad('FOLDER_ID shape')

const id1 = newFolderId([], NOW, () => 0.5)
validFolder(id1) ? ok('a minted id is valid') : bad('minted id ' + id1)
const id2 = newFolderId([id1], NOW, () => 0.5)
validFolder(id2) && id2 !== id1 ? ok('a minted id avoids a live one even when the dice repeat')
                                : bad('collision: ' + id1 + ' ' + id2)

// ── names ───────────────────────────────────────────────────────────────────
eq(cleanName(' My  work\n'), 'My work', 'whitespace collapses and trims')
eq(cleanName('   '), '', 'blank is nothing')
eq(cleanName(undefined), '', 'a missing name is nothing')
!cleanName('a|~|b').includes('|~|') ? ok('the row delimiter never survives in a name') : bad('delimiter kept')
eq(cleanName('a\u0000b\u0007c‮d'), 'abcd', 'control and bidi-override characters are dropped')
eq(cleanName('x'.repeat(10000)).length, MAX_NAME, 'a 10 000 character name is cut to ' + MAX_NAME)
eq(cleanName('<b>x</b>'), '<b>x</b>', 'markup is kept as text — it is escaped when drawn')

// ── reading the file ────────────────────────────────────────────────────────
const file = (...fs) => JSON.stringify({ v: 1, folders: fs })
eq(parseRegistry(file(F(A, 'Work'), F(B, 'Home'))), { folders: [F(A, 'Work'), F(B, 'Home')], corrupt: false }, 'a good file reads as written')
eq(parseRegistry(null), { folders: [], corrupt: false }, 'no file is an empty list, not a corrupt one')
eq(parseRegistry(''), { folders: [], corrupt: false }, 'an empty file is an empty list')
eq(parseRegistry('{'), { folders: [], corrupt: true }, 'broken JSON is corrupt')
eq(parseRegistry('[]'), { folders: [], corrupt: true }, 'an array at the root is corrupt')
eq(parseRegistry('{"v":1,"folders":"x"}'), { folders: [], corrupt: true }, 'folders that are not a list are corrupt')
eq(parseRegistry(file(F('bad'), F(A, 'ok'), { id: B }, { id: C, name: '  ' })).folders, [F(A, 'ok')],
   'entries with a bad id or no usable name are dropped, the rest kept')
eq(parseRegistry(file(F(A, 'one'), F(A, 'two'))).folders, [F(A, 'one')], 'a duplicate id keeps the first')
const many = Array.from({ length: 60 }, (_, i) => F('f' + String(i).padStart(9, '0')))
eq(parseRegistry(file(...many)).folders.length, MAX_FOLDERS, 'more than ' + MAX_FOLDERS + ' entries are cut')
eq(parseRegistry(JSON.stringify({ v: 1, folders: [{ id: A, name: 'W', junk: 1 }], extra: true })).folders, [F(A, 'W')],
   'unknown keys are ignored and not carried')
eq(parseRegistry(serializeRegistry([F(A, 'Work'), F(B, 'Home')])).folders, [F(A, 'Work'), F(B, 'Home')], 'serialise then parse round-trips')

// ── changing the list ───────────────────────────────────────────────────────
const r1 = addFolder([F(A, 'Work')], '  New folder ', NOW, R0)
r1 && validFolder(r1.id) && r1.folders.length === 2 && r1.folders[1].name === 'New folder' && r1.folders[0].id === A
  ? ok('add appends a folder with a clean name') : bad('add: ' + JSON.stringify(r1))
eq(addFolder([], '   ', NOW, R0), null, 'add with a blank name is refused')
eq(addFolder(Array.from({ length: MAX_FOLDERS }, (_, i) => F('f' + String(i).padStart(9, '0'))), 'x', NOW, R0), null,
   'add to a full list is refused')
eq(renameFolder([F(A, 'Work'), F(B, 'Home')], B, ' Play '), [F(A, 'Work'), F(B, 'Play')], 'rename changes only that folder')
eq(renameFolder([F(A)], C, 'x'), null, 'rename of an unknown folder is refused')
eq(renameFolder([F(A)], A, '   '), null, 'rename to a blank is refused')
eq(deleteFolder([F(A), F(B)], A), [F(B)], 'delete removes the folder')
eq(deleteFolder([F(A)], C), [F(A)], 'delete of an unknown folder changes nothing')
eq(moveFolder([F(A), F(B), F(C)], C, A), [F(C), F(A), F(B)], 'move before another folder')
eq(moveFolder([F(A), F(B), F(C)], A, null), [F(B), F(C), F(A)], 'move to the end with no "before"')
eq(moveFolder([F(A), F(B)], A, A), [F(A), F(B)], 'move before itself is no change')
eq(moveFolder([F(A), F(B)], C, null), null, 'move of an unknown folder is refused')
eq(moveFolder([F(A), F(B)], A, C), null, 'move before an unknown folder is refused')

// ── what a folder shows ─────────────────────────────────────────────────────
const G1 = '0.aaaaaa01', G2 = '1.bbbbbb02'
const T = (id, folder = '', group = '') => ({ id, folder: folder || null, group: group || null })
const REG = [F(A, 'A'), F(B, 'B')]
const ids = l => l.map(s => s.id)
eq([folderOf(T('x', A), REG), folderOf(T('x', C), REG), folderOf(T('x'), REG), folderOf({ id: 'x', folder: 'junk' }, REG), folderOf({ id: 'x' }, REG)],
   [A, '', '', '', ''], 'a tab is in its folder; none, an unknown id or garbage is Main')
const mix = [T('a1', A), T('b1', B), T('m1'), T('x1', C), T('a2', A)]
eq([ids(visibleTabs(mix, REG, A)), ids(visibleTabs(mix, REG, '')), ids(visibleTabs(mix, REG, B))],
   [['a1', 'a2'], ['m1', 'x1'], ['b1']], 'a folder shows its own tabs in order; Main takes the tabs of a deleted folder')

// ── putting a folder's reorder back into the whole list ─────────────────────
const five = [T('a1', A), T('b1', B), T('a2', A), T('b2', B), T('a3', A)]
eq(spliceVisibleOrder(five, ['a3', 'a1', 'a2']), ['a3', 'b1', 'a1', 'b2', 'a2'], 'a folder reorders into its own slots; the other folder never moves')
eq(spliceVisibleOrder(five, ['a1', 'a2', 'a3']), ids(five), 'the same order splices to the same list')
eq([spliceVisibleOrder(five, ['a1', 'zz']), spliceVisibleOrder(five, ['a1', 'a1']), spliceVisibleOrder(five, [])],
   [null, null, ids(five)], 'an unknown or repeated id is refused; naming nothing changes nothing')

// ── filing ──────────────────────────────────────────────────────────────────
const shapeOf = r => r && [r.ids, r.groups, r.folder]
/* The list as the host would leave it after a filing. */
const apply = (list, r, moved) => {
  const by = new Map(list.map(s => [s.id, s]))
  return r.ids.map((id, k) => ({ ...by.get(id), group: r.groups[k] || null,
                                 folder: (moved.includes(id) ? r.folder : by.get(id).folder) || null }))
}
const grp3 = [T('a1', A, G1), T('a2', A, G1), T('a3', A, G1), T('b1', B), T('b2', B, G2), T('b3', B, G2)]
eq(shapeOf(fileTabs(grp3, REG, ['a2'], B)), [['a1', 'a3', 'a2', 'b1', 'b2', 'b3'], [G1, G1, '', '', G2, G2], B],
   'a tab filed out of a group of three leaves it, and lands at the top of the folder, above its first tab')
eq(shapeOf(fileTabs([T('a1', A, G1), T('a2', A, G1), T('m1')], REG, ['a1'], '')), [['a2', 'a1', 'm1'], ['', '', ''], ''],
   'a group left with one tab dissolves')
{
  const list = [T('b1', B), T('a1', A, G1), T('a2', A, G1), T('a3', A, G1)]
  eq(shapeOf(fileTabs(list, REG, ['a1', 'a2', 'a3'], B)), [['a1', 'a2', 'a3', 'b1'], [G1, G1, G1, ''], B],
     'a whole group moves as a block, keeps its id and its order, and lands above the destination')
}
eq(shapeOf(fileTabs(grp3, REG, ['a1', 'a2'], B)), [['a3', 'a1', 'a2', 'b1', 'b2', 'b3'], ['', '', '', '', G2, G2], B],
   'two of three members named: both leave the group, and the last one left alone is no group')
{
  const r = fileTabs([T('a1', A), T('m1')], REG, ['m1'], A)
  eq(shapeOf(r), [['m1', 'a1'], ['', ''], A], 'filing into a folder puts the tab first in it')
}
{
  const r = fileTabs([T('m1'), T('x1'), T('m2')], REG, ['x1'], A)
  eq(shapeOf(r), [['m1', 'x1', 'm2'], ['', '', ''], A], 'filing into an empty folder keeps the tab where it was')
}
eq(shapeOf(fileTabs([T('a1', A), T('m1')], REG, ['a1'], C)), [['a1', 'm1'], ['', ''], ''],
   'a well-formed folder that no longer exists means Main')
eq([fileTabs(five, REG, ['a1'], 'junk'), fileTabs(five, REG, ['a1'], 'F' + 'a'.repeat(9)), fileTabs(five, REG, ['zz'], A),
    fileTabs(five, REG, [], A), fileTabs(five, REG, ['a1', 'a1'], B), fileTabs(five, REG, 'a1', B)],
   [null, null, null, null, null, null], 'a malformed folder, an unknown tab, nothing or a repeat is refused')
eq(fileTabs(five, REG, ['a1', 'a2'], A), null, 'filing a tab where it already is does nothing')
{
  // a destination whose first tab is in a group: the moved tab must land outside it
  const list = [T('m1'), T('b1', B, G2), T('b2', B, G2)]
  const after = apply(list, fileTabs(list, REG, ['m1'], B), ['m1'])
  eq(railItems(visibleTabs(after, REG, B)).map(i => i.kind === 'tab' ? i.s.id : i.members.map(m => m.id)), ['m1', ['b1', 'b2']],
     'a tab filed above a group in the destination does not split it')
}
{
  // many random filings never leave a split group or a group of one in any folder
  let bad1 = 0, n = 0
  let seed = 12345
  const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296
  let list = [T('a1', A, G1), T('a2', A, G1), T('a3', A), T('b1', B, G2), T('b2', B, G2), T('b3', B), T('m1'), T('m2'), T('m3')]
  const dests = [A, B, '']
  for (let i = 0; i < 400; i++){
    const pick = list[Math.floor(rnd() * list.length) % list.length]
    const grp = pick.group && rnd() < 0.5 ? list.filter(s => s.group === pick.group).map(s => s.id) : [pick.id]
    const r = fileTabs(list, REG, grp, dests[Math.floor(rnd() * 3) % 3])
    if (!r) continue
    n++
    list = apply(list, r, grp)
    for (const f of [A, B, ''])
      for (const it of railItems(visibleTabs(list, REG, f)))
        if (it.kind === 'group' && it.members.length < 2) bad1++
    // every group id lives in exactly one run, in exactly one folder
    const runs = new Map()
    for (const f of [A, B, '']) for (const it of railItems(visibleTabs(list, REG, f)))
      if (it.kind === 'group') runs.set(it.id, (runs.get(it.id) ?? 0) + 1)
    const stray = list.filter(s => s.group && !runs.has(s.group)).length
    if ([...runs.values()].some(c => c > 1) || stray) bad1++
  }
  bad1 === 0 && n > 100 ? ok(`${n} random filings leave no group of one, no split group and no stray group id`)
                        : bad(`${bad1} bad states in ${n} filings`)
}

// ── which tab to land on, which folder to open on ───────────────────────────
{
  const l = [T('m1'), T('a1', A), T('a2', A), T('b1', B)]
  eq([pickFallback(l, REG, A, 'a1'), pickFallback(l, REG, A, 'a2')], [{ id: 'a2', folder: A }, { id: 'a1', folder: A }],
     'the next tab comes from the folder you are viewing')
  eq(pickFallback([T('m1'), T('a1', A)], REG, A, 'a1'), { id: 'm1', folder: '' },
     'if that folder has no other tab, the first tab anywhere — and the view follows it')
  eq(pickFallback([T('a1', A)], REG, A, 'a1'), null, 'no tab left is null')
}
eq([initialView({ link: '', saved: A, open: B }, REG), initialView({ link: B, saved: A, open: '' }, REG),
    initialView({ link: null, saved: A, open: B }, REG), initialView({ link: null, saved: C, open: B }, REG),
    initialView({ link: null, saved: null, open: null }, REG), initialView({ link: undefined, saved: undefined, open: C }, REG)],
   ['', B, A, B, '', ''], 'the first view: a link beats the saved folder, a vanished folder is skipped, nothing is Main')

// ── deleting a folder ───────────────────────────────────────────────────────
{
  // A's tabs are spread through the global order, the way new tabs land at the top of ANY folder
  const g = [T('a1', A, G1), T('m1'), T('a2', A, G1), T('b1', B), T('a3', A)]
  const r = dissolveFolder(g, REG, A)
  eq([r.ids, r.groups], [['a1', 'a2', 'a3', 'm1', 'b1'], [G1, G1, '', '', '']],
     'a deleted folder\'s tabs go to Main as one block in their own order, so a group that was one run in the folder is still one run')
  const after = apply(g, { ...r, folder: '' }, ['a1', 'a2', 'a3'])
  const mainNow = visibleTabs(after, REG.filter(f => f.id !== A), '')
  eq(railItems(mainNow).map(it => it.kind === 'group' ? it.members.map(m => m.id) : it.s.id),
     [['a1', 'a2'], 'a3', 'm1'], 'and Main shows the group whole')
  eq(dissolveFolder(g, REG, C), null, 'an unknown folder has nothing to dissolve')
  eq([dissolveFolder(g, REG, ''), dissolveFolder(g, REG, 'nope'), dissolveFolder([T('m1')], REG, A)], [null, null, null],
     'Main, a bad id or an empty folder: nothing to do')
  eq(shapeOf2(dissolveFolder([T('a1', A, G1), T('b1', B)], REG, A)), [['a1', 'b1'], ['', '']],
     'a group left alone in the list (a leftover id on one tab) is cleared, never kept as a group of one')
  eq(shapeOf2(dissolveFolder([T('m1'), T('a1', A), T('a2', A)], REG, A)), [['a1', 'a2', 'm1'], ['', '', '']],
     'the block lands above Main\'s first tab, where filing puts it')
  eq(shapeOf2(dissolveFolder([T('b1', B), T('a1', A)], [F(A, 'A'), F(B, 'B')], A)), [['b1', 'a1'], ['', '']],
     'with Main empty the tabs stay where they were')
}
{
  const bg = l => [...brokenGroups(l, REG)].sort()
  eq(bg([T('a1', A, G1), T('a2', A, G1), T('b1', B, G2), T('b2', B, G2), T('m1')]), [], 'whole groups in their own folders are fine')
  eq(bg([T('a1', A, G1), T('m1'), T('a2', A, G1)]), [], 'a tab of another folder between members does not break a group: it is a run in ITS folder')
  eq(bg([T('a1', A, G1), T('a2', A), T('a3', A, G1)]), [G1], 'a tab of the same folder between members breaks it')
  eq(bg([T('a1', A, G1), T('b1', B, G1)]), [G1], 'a group across two folders is broken')
  eq(bg([T('a1', A, G1), T('b1', B)]), [G1], 'a group of one is broken')
  eq(bg([T('a1', A, G1), T('a2', A, G1), T('x1', 'fgone00001', G2), T('m1', '', G2)]), [], 'a tab in a deleted folder counts as Main, so it can group with a Main tab')
}
function shapeOf2(r){ return r && [r.ids, r.groups] }

// ── the dot ─────────────────────────────────────────────────────────────────
{
  const st = { w: 'wait', b: 'busy', d: 'done', i: '' }
  const s = (id, folder, state) => ({ ...T(id, folder), state })
  const c = rollup([s('1', A, 'w'), s('2', A, 'b'), s('3', A, 'd'), s('4', B, 'b'), s('5', B, 'i'), s('6', '', 'd'), s('7', C, 'b'), s('8', B, 'b')],
                   REG, x => st[x.state[0]] ?? '')
  eq([c.get(A), c.get(B), c.get('')],
     [{ wait: 1, busy: 1, done: 1, total: 3, top: 'wait' }, { wait: 0, busy: 2, done: 0, total: 3, top: 'busy' },
      { wait: 0, busy: 1, done: 1, total: 2, top: 'busy' }],
     'a chip wears the loudest state; idle tabs count in total but say nothing; a deleted folder\'s tabs count in Main')
  eq(rollup([s('1', A, 'i')], REG, () => '').get(A).top, '', 'only idle tabs: no dot')
  eq(rollup([], REG, () => '').get(B), { wait: 0, busy: 0, done: 0, total: 0, top: '' }, 'every folder has an entry, even an empty one')
}
eq([dotTitle('oneterm', { wait: 1, busy: 2, done: 1 }), dotTitle('oneterm', { wait: 0, busy: 1, done: 0 }), dotTitle('oneterm', { wait: 0, busy: 0, done: 0 })],
   ['oneterm · 1 needs you · 2 working · 1 finished', 'oneterm · 1 working', 'oneterm'], 'the tooltip names the folder and the counts')

console.log(`\n  ${pass} passed, ${fail} failed`)
if (fail) process.exit(1)
console.log('  folder decisions hold.\n')
