/* The tab snapshot: what a crash leaves behind and what a restore reads.
 *   node test/tabsnap.test.mjs
 */
import { mkdtemp, writeFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseSnapshot, serializeSnapshot, updateSnapshot, missingSnapshotTabs, emptySnapshot, MAX_TABS, CLOSED_MAX }
  from '../tabsnap.mjs'
import { createSnapStore } from '../snapstore.mjs'

let pass = 0, fail = 0
const ok  = m => { console.log(`  \x1b[32m✓\x1b[0m ${m}`); pass++ }
const bad = m => { console.log(`  \x1b[31m✗\x1b[0m ${m}`); fail++ }
const eq = (got, want, m) => JSON.stringify(got) === JSON.stringify(want)
  ? ok(m) : bad(`${m}\n      got  ${JSON.stringify(got)}\n      want ${JSON.stringify(want)}`)

const F = 'faaaaaaaa1', G = '0.abc123'
const CONV = '11111111-2222-3333-4444-555555555555'
const sess = (id, over = {}) => ({
  id, label: 'l-' + id, cwd: '/tmp/' + id, cmd: 'claude', skip: false,
  provider: null, account: null, folder: null, group: null, convId: null, ...over,
})
let n = 0
const mint = () => 'k' + (++n).toString(36)

console.log('\noneterm tab snapshot\n')

// ── the file ──
eq(parseSnapshot(null), { tabs: [], now: [], closed: [], corrupt: false }, 'no file is an empty snapshot')
eq(parseSnapshot('{nope').corrupt, true, 'text that is not JSON is flagged corrupt')
eq(parseSnapshot('[1,2]').corrupt, true, 'JSON of the wrong shape is flagged corrupt')
{
  const doc = { v: 1, tabs: [
    { key: 'ka', id: 'saaaa1', cwd: '/work/a', label: 'A', cmd: 'claude', skip: true, provider: 'deepseek',
      account: 'amx1', folder: F, group: G, conv: CONV, extra: 'drop me' },
    { key: 'ka', id: 'saaaa1', cwd: 'relative', label: 'bad cwd' },
    { key: 'kb', id: 'sbbbb2', cwd: '/work/b', cmd: 'shell', skip: true, provider: 'deepseek', conv: CONV },
    { key: 'kc', id: 'sbbbb2', cwd: '/work/c', cmd: 'weird', folder: 'nope', group: 'bad', conv: 'nope' },
  ], now: ['kb', 'nope', 'kc', 'kb'] }
  const p = parseSnapshot(JSON.stringify(doc))
  eq(p.corrupt, false, 'a real snapshot parses')
  eq(p.tabs.length, 3, 'bad entries are dropped')
  eq(p.tabs[0], { key: 'ka', id: 'saaaa1', label: 'A', cwd: '/work/a', cmd: 'claude', skip: true,
    provider: 'deepseek', account: 'amx1', folder: F, group: G, conv: CONV }, 'valid entry round-trips its fields')
  eq(p.tabs[1], { key: 'kb', id: 'sbbbb2', label: 'b', cwd: '/work/b', cmd: 'shell', skip: false,
    provider: null, account: null, folder: null, group: null, conv: null },
    'a shell keeps no claude flags; an empty label falls back to the cwd basename')
  eq(p.tabs[2].id, null, 'a repeated session id is not trusted on the second entry')
  eq(p.tabs[2].cmd, 'shell', 'an unknown cmd is a shell')
  eq(p.tabs[2].key === 'ka' || p.tabs[2].key === 'kb', false, 'a duplicated key is replaced')
  eq(p.now, ['kb', 'kc'], 'Now keeps known keys only, in order, no repeats')
}
eq(parseSnapshot(serializeSnapshot({ tabs: [{ key: 'ka', id: 's1abc', cwd: '/x', label: 'x', cmd: 'shell' }], now: [] })).tabs.length,
   1, 'serialize round-trips through parse')
eq(parseSnapshot(JSON.stringify({ tabs: Array.from({ length: MAX_TABS + 5 }, (_, i) => ({ key: 'k' + i, cwd: '/p/' + i })) })).tabs.length,
   MAX_TABS, 'the list is capped')

// ── building from the live rail ──
eq(updateSnapshot(emptySnapshot(), [], [], { mint }), { tabs: [], now: [], closed: [] }, 'nothing live builds nothing')
{
  const live = [
    sess('saaa1', { convId: CONV }),
    sess('sbbb2', { cmd: 'shell', skip: false, convId: undefined }),
    sess('sccc3', { label: 'Deep', cwd: '/w', skip: true, provider: 'deepseek', account: 'amx1', folder: F, group: G, convId: CONV }),
  ]
  const snap = updateSnapshot(emptySnapshot(), live, ['sccc3', 'saaa1'], { mint })
  eq(snap.tabs.map(t => [t.id, t.label, t.cmd, t.provider, t.conv]), [
    ['saaa1', 'l-saaa1', 'claude', null, CONV],
    ['sbbb2', 'l-sbbb2', 'shell', null, null],
    ['sccc3', 'Deep', 'claude', 'deepseek', CONV],
  ], 'every live tab becomes an entry with its conversation')
  eq(snap.now, [snap.tabs[2].key, snap.tabs[0].key], 'Now is stored as entry keys in Now order')

  // ── rename / file / recursion updates in place ──
  const moved = live.map(s => s.id === 'saaa1' ? { ...s, label: 'Renamed', folder: F } : s)
  const snap2 = updateSnapshot(snap, moved, ['sccc3', 'saaa1'], { mint })
  eq(snap2.tabs.find(t => t.id === 'saaa1').label, 'Renamed', 'a rename updates the entry')
  eq(snap2.tabs.find(t => t.id === 'saaa1').folder, F, 'a folder move updates the entry')
  eq(snap2.tabs.length, 3, 'still three entries')

  // host restart before the hook has reported: a null conv on the live read
  // must not erase the conversation the entry already knows
  const noConv = moved.map(s => ({ ...s, convId: undefined }))
  const snap3 = updateSnapshot(snap2, noConv, ['sccc3', 'saaa1'], { mint })
  eq(snap3.tabs.find(t => t.id === 'saaa1').conv, CONV, 'an unknown live conv keeps the saved conversation')
  eq(snap3.tabs.find(t => t.id === 'sccc3').conv, CONV, 'and the deepseek tab keeps its conversation too')
  // a tab that became a shell loses its conversation
  const shell = moved.map(s => s.id === 'saaa1' ? { ...s, cmd: 'shell', convId: undefined } : s)
  eq(updateSnapshot(snap2, shell, ['sccc3', 'saaa1'], { mint }).tabs.find(t => t.id === 'saaa1').conv, null,
    'a tab that fell through to a shell reports no conversation')
}

// ── crash: entries stay as missing, order and Now preserved ──
{
  const live = [sess('saaa1', { convId: CONV }), sess('sbbb2', { cmd: 'shell' })]
  const before = updateSnapshot(emptySnapshot(), live, ['sbbb2', 'saaa1'], { mint })
  const afterCrash = updateSnapshot(before, [], [], { mint })
  eq(afterCrash.tabs.map(t => t.id), ['saaa1', 'sbbb2'], 'with nothing live, every entry stays missing in order')
  eq(afterCrash.now, before.now, 'Now membership of missing entries is kept')
  eq(missingSnapshotTabs(afterCrash, []).length, 2, 'both count as restorable')

  // a brand new tab after reboot must not wipe the missing ones
  const cur = sess('snew9', { cmd: 'shell' })
  const withNew = updateSnapshot(afterCrash, [cur], [], { mint })
  eq(withNew.tabs.map(t => [t.id, t.label]), [['snew9', 'l-snew9'], ['saaa1', 'l-saaa1'], ['sbbb2', 'l-sbbb2']],
    'a new tab lands first and the missing entries stay after it')
  eq(missingSnapshotTabs(withNew, [cur]).map(t => t.id), ['saaa1', 'sbbb2'], 'the missing ones are still what Restore offers')
  eq(withNew.now, before.now, 'the missing entries are still in Now')

  // resuming the same conversation by hand adopts the missing entry
  const adopted = sess('sres7', { convId: CONV })
  const withResume = updateSnapshot(withNew, [cur, adopted], [], { mint })
  const hits = withResume.tabs.filter(t => t.conv === CONV)
  eq(hits.length, 1, 'hand-resuming a missing conversation does not duplicate its entry')
  eq(hits[0].id, 'sres7', 'the adopted entry takes the new session id')
  eq(hits[0].key, before.tabs[0].key, 'and keeps its key (so Now still points at it)')
}

// ── closing a tab moves it to `closed`; missing entries stay ──
{
  const live = [sess('saaa1'), sess('sbbb2')]
  const before = updateSnapshot(emptySnapshot(), live, ['saaa1'], { mint })
  const after = updateSnapshot(before, [live[0]], ['saaa1'], { killed: new Set(['sbbb2']), closedAt: 5000, mint })
  eq(after.tabs.map(t => t.id), ['saaa1'], 'an explicitly killed tab leaves the rail snapshot')
  eq(after.closed.map(t => [t.id, t.label, t.closedAt]), [['sbbb2', 'l-sbbb2', 5000]],
    'the killed tab is kept as recently closed with its name and close time')
  eq(after.now, [before.tabs[0].key], 'its Now entry goes with it')
  const last = updateSnapshot(after, [], [], { killed: new Set(['saaa1']), closedAt: 6000, mint })
  eq(last.tabs, [], 'closing the last tab empties the rail snapshot')
  eq(last.closed.map(t => [t.id, t.closedAt]), [['saaa1', 6000], ['sbbb2', 5000]],
    'closed tabs are newest first, and the previous closed tab stays')
  const dead = updateSnapshot(before, [], [], { mint })
  eq(updateSnapshot(dead, [], [], { mint }).tabs.length, 2, 'tabs that vanished without a kill are never dropped')
  // resuming the same conversation by hand removes the closed entry
  const convLive = sess('saaa1', { convId: CONV })
  const s0 = updateSnapshot(emptySnapshot(), [convLive], [], { mint })
  const closedIt = updateSnapshot(s0, [], [], { killed: new Set(['saaa1']), closedAt: 7000, mint })
  eq(closedIt.closed.length, 1, 'closed conversation kept while nothing runs it')
  const resumed = updateSnapshot(closedIt, [sess('snew9', { convId: CONV })], [], { mint })
  eq(resumed.closed, [], 'resuming the conversation removes it from recently closed')
  eq(resumed.tabs.filter(t => t.conv === CONV).length, 1, 'and the live tab has its entry')
}
{
  const doc = { v: 1, tabs: [], now: [], closed: [
    { key: 'kc', id: 'saaa1', label: 'Closed one', cwd: '/w/c', cmd: 'shell', closedAt: 1234 },
    { key: 'kd', cwd: '/w/d', cmd: 'shell' },   // no closedAt: not a closed tab
    ...Array.from({ length: CLOSED_MAX + 5 }, (_, i) => ({ key: 'ke' + i, cwd: '/w/' + i, cmd: 'shell', closedAt: i })),
  ] }
  const p = parseSnapshot(JSON.stringify(doc))
  eq(p.closed.length, CLOSED_MAX, 'closed list is capped')
  eq([p.closed[0].label, p.closed[0].closedAt], ['Closed one', 1234], 'closed entries keep label and time')
  eq(parseSnapshot(serializeSnapshot({ tabs: [], now: [], closed: p.closed })).closed, p.closed,
    'closed entries round-trip through serialize')
}

// ── Now tracks live tabs exactly, and missing ones keep theirs ──
{
  const two = [sess('saaa1'), sess('sbbb2')]
  const s = updateSnapshot(emptySnapshot(), two, ['saaa1', 'sbbb2'], { mint })
  const dropped = updateSnapshot(s, two, ['sbbb2'], { mint })
  eq(dropped.now, [s.tabs[1].key], 'dropping a live tab from Now removes it from the snapshot Now')
  const reordered = updateSnapshot(dropped, two, ['sbbb2', 'saaa1'], { mint })
  eq(reordered.now, [s.tabs[1].key, s.tabs[0].key], 'Now order follows the live Now list')
  // a missing tab plus a live one: the missing entry keeps its original Now slot
  const gone = updateSnapshot(reordered, [two[0]], ['saaa1'], { mint })
  eq(gone.now, [s.tabs[1].key, s.tabs[0].key], 'a missing Now entry keeps its slot relative to the live one')
}

// ── partial crash: surviving tabs keep their positions around missing ones ──
{
  const A = sess('saaa1'), B = sess('sbbb2'), C = sess('sccc3')
  const full = updateSnapshot(emptySnapshot(), [A, B, C], ['saaa1', 'sbbb2', 'sccc3'], { mint })
  const partial = updateSnapshot(full, [A, C], ['saaa1', 'sccc3'], { mint })
  eq(partial.tabs.map(t => t.id), ['saaa1', 'sbbb2', 'sccc3'],
    'a missing tab stays between the surviving tabs it was between')
  eq(partial.now.map(k => full.tabs.find(t => t.key === k)?.id), ['saaa1', 'sbbb2', 'sccc3'],
    'Now keeps the missing tab in its original slot')
  eq(missingSnapshotTabs(partial, [A, C]).map(t => t.id), ['sbbb2'], 'only the dead one is offered for restore')
}

// ── two live tabs on the same conversation do not share one entry ──
{
  const L = sess('sbbb2', { convId: CONV })
  const initial = updateSnapshot(emptySnapshot(), [L], [], { mint })
  // a new tab resumes the same conversation, and is listed before the owner
  const S = sess('sccc3', { convId: CONV })
  const next = updateSnapshot(initial, [S, L], [], { mint })
  eq(next.tabs.map(t => t.id).sort(), ['sbbb2', 'sccc3'], 'both live tabs have an entry of their own')
  eq(new Set(next.tabs.map(t => t.key)).size, 2, 'the two entries have distinct keys')
}

// ── the store ──
const dir = await mkdtemp(join(tmpdir(), 'oneterm-tabsnap-'))
try {
  const p = join(dir, 'nested', 'tabs.json')
  const s1 = createSnapStore(p)
  eq(await s1.load(), { tabs: [], now: [], closed: [] }, 'no file loads empty')
  const snap = updateSnapshot(emptySnapshot(), [sess('saaa1', { convId: CONV })], ['saaa1'], { mint })
  await s1.save(snap)
  eq(await createSnapStore(p).load(), snap, 'a new store reads it back (directory created)')
  eq((await readdir(join(dir, 'nested'))).sort(), ['tabs.json'], 'no temp file is left behind')

  const p2 = join(dir, 'corrupt.json')
  await writeFile(p2, '{"v":1,"tabs":[')
  let t = 1000
  const s2 = createSnapStore(p2, () => t++)
  eq(await s2.load(), { tabs: [], now: [], closed: [] }, 'a corrupt file loads empty')
  await s2.save(snap)
  eq((await readdir(dir)).filter(f => f.startsWith('corrupt.json.bad')), ['corrupt.json.bad-1000'],
    'the unreadable file is kept aside once')
  eq((await createSnapStore(p2).load()).tabs.length, 1, 'and the good snapshot is written')
  await s2.save(emptySnapshot())
  eq((await readdir(dir)).filter(f => f.startsWith('corrupt.json.bad')).length, 1, 'a second save makes no second copy')
} finally {
  await rm(dir, { recursive: true, force: true })
}

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
