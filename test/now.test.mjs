/* Now: the list of tabs you are working on right now. The page imports the
 * same module from /now.mjs and the host imports it too.
 *   node test/now.test.mjs
 */
import { mkdtemp, readFile, writeFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseNow, serializeNow, addNow, dropNow, orderNow, nowTabs, nowFallback, nowRollup, validTab, MAX_NOW } from '../now.mjs'
import { createNowStore } from '../nowstore.mjs'

let pass = 0, fail = 0
const ok  = m => { console.log(`  \x1b[32m✓\x1b[0m ${m}`); pass++ }
const bad = m => { console.log(`  \x1b[31m✗\x1b[0m ${m}`); fail++ }
const eq = (got, want, m) => JSON.stringify(got) === JSON.stringify(want)
  ? ok(m) : bad(`${m}\n      got  ${JSON.stringify(got)}\n      want ${JSON.stringify(want)}`)

const A = 'saaaa1', B = 'sbbbb2', C = 'scccc3', D = 'sdddd4'
const tabs = ids => ids.map(id => ({ id, label: id }))

console.log('\noneterm Now\n')

// ── ids ──
eq([A, 'oneterm_sx', '', null, 's', 'sABCD1', 's' + 'a'.repeat(17)].map(validTab),
   [true, false, false, false, false, false, false], 'only ids the host mints are tab ids')

// ── the file ──
eq(parseNow(null), { ids: [], corrupt: false }, 'no file is an empty list')
eq(parseNow('  \n'), { ids: [], corrupt: false }, 'an empty file is an empty list')
eq(parseNow('{nope'), { ids: [], corrupt: true }, 'text that is not JSON is flagged corrupt')
eq(parseNow('[1,2]'), { ids: [], corrupt: true }, 'JSON of the wrong shape is flagged corrupt')
eq(parseNow(JSON.stringify({ v: 1, ids: [A, 'bad id', A, B, 7] })), { ids: [A, B], corrupt: false },
   'bad and repeated ids are dropped, the rest kept in order')
eq(parseNow(serializeNow([B, A])).ids, [B, A], 'serialize round-trips')
eq(parseNow(JSON.stringify({ ids: Array.from({ length: MAX_NOW + 5 }, (_, i) => 's' + (10000 + i)) })).ids.length,
   MAX_NOW, 'the list is capped')

// ── add ──
eq(addNow([], [A]), [A], 'adds to an empty list')
eq(addNow([A, B], [C]), [C, A, B], 'a new tab lands at the top')
eq(addNow([A, B], [C, D]), [C, D, A, B], 'several land at the top in the order given')
eq(addNow([A, B], [B]), null, 'a tab already in Now: nothing changes (it keeps its place)')
eq(addNow([A, B], [C, B]), [C, A, B], 'a mix: only the new one moves in, the old one stays put')
eq(addNow([A, B], ['nope']), null, 'an id that is not a tab id changes nothing')
eq(addNow([A, B, C], [D], null, B), [A, B, D, C], 'with `after`, it lands straight under that tab')
eq(addNow([A, B], [D], null, C), [D, A, B], '`after` a tab not in Now: the top, as usual')
eq(addNow([A, B], [C], new Set([B, C])), [C, B], 'with `live`, gone tabs are pruned in the same step')
eq(addNow([A], [C], new Set([A])), null, 'a tab that does not exist is not added')

// ── drop ──
eq(dropNow([A, B, C], [B]), [A, C], 'drops one, the others keep their order')
eq(dropNow([A, B], [C]), null, 'dropping what is not there changes nothing')
eq(dropNow([A, B, C], [A], new Set([A, C])), [C], 'and prunes the gone tabs with it')

// ── order ──
eq(orderNow([A, B, C], [C, A, B]), [C, A, B], 'a drag inside Now is Now\'s new order')
eq(orderNow([A, B, C], [A, B, C]), null, 'the same order is no change')
eq(orderNow([A, B, C], [B, A]), [B, A, C], 'a tab another window just added (not shown yet) keeps a place after')
eq(orderNow([A, B], [B, D]), null, 'an id not in Now makes it no order at all')
eq(orderNow([A, B], [B, B]), null, 'a repeated id makes it no order at all')
eq(orderNow([A, B, C], [C, B, A], new Set([A, C])), [C, A], 'gone tabs are pruned')

// ── what the view shows ──
eq(nowTabs(tabs([A, B, C]), [C, D, A]).map(s => s.id), [C, A], 'Now shows its own order, and skips gone tabs')
eq(nowTabs(tabs([A]), []).length, 0, 'an empty Now shows nothing')

// ── where to go when the open tab is gone ──
eq(nowFallback(tabs([A, B, C]), [A, B, C], B), C, 'the next Now tab')
eq(nowFallback(tabs([A, B, C]), [A, B, C], C), B, 'the last one gone: the one before')
eq(nowFallback(tabs([A, C]), [A, B, C], B), C, 'works after the gone tab has already left the list of tabs')
eq(nowFallback(tabs([A, D]), [A], A), null, 'no other Now tab: null (the caller leaves Now)')
eq(nowFallback(tabs([A, B]), [A, B], D), A, 'a tab that was never in Now: the first Now tab')

// ── the chip's dot ──
const st = { [A]: 'busy', [B]: 'wait', [C]: '', [D]: 'done' }
const roll = nowRollup(tabs([A, B, C, D]), [A, C, D], s => st[s.id])
eq([roll.busy, roll.wait, roll.done, roll.total, roll.top], [1, 0, 1, 3, 'busy'], 'counts Now tabs only; loudest wins')
eq(nowRollup(tabs([A, B]), [A, B], s => st[s.id]).top, 'wait', 'needs-you beats working')
eq(nowRollup(tabs([C]), [C], s => st[s.id]).top, '', 'idle says nothing')

// ── the store ──
const dir = await mkdtemp(join(tmpdir(), 'oneterm-now-'))
try {
  const p = join(dir, 'deep', 'now.json')
  const s1 = createNowStore(p)
  eq(await s1.load(), [], 'no file loads as an empty list')
  await s1.save([B, A])
  eq(await createNowStore(p).load(), [B, A], 'a new store reads it back')
  eq((await readdir(join(dir, 'deep'))).sort(), ['now.json'], 'no temp file is left behind')
  await writeFile(p, 'not ours')
  const s2 = createNowStore(p, () => 123)
  eq(await s2.load(), [], 'a file that is not ours loads as empty')
  await s2.save([A])
  eq((await readdir(join(dir, 'deep'))).sort(), ['now.json', 'now.json.bad-123'], '…and is kept aside before the first write')
  eq(await readFile(join(dir, 'deep', 'now.json.bad-123'), 'utf8'), 'not ours', 'with its text intact')
} finally { await rm(dir, { recursive: true, force: true }) }

console.log(`\n  ${pass} passed, ${fail} failed\n`)
process.exit(fail ? 1 : 0)
