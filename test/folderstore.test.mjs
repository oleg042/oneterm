/* The folder list on disk: where it lives, that a write is whole or absent,
 * and that a file we could not read is kept rather than written over.
 *   node test/folderstore.test.mjs
 */
import { mkdtemp, readFile, writeFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createFolderStore } from '../folderstore.mjs'

let pass = 0, fail = 0
const ok  = m => { console.log(`  \x1b[32m✓\x1b[0m ${m}`); pass++ }
const bad = m => { console.log(`  \x1b[31m✗\x1b[0m ${m}`); fail++ }
const eq = (got, want, m) => JSON.stringify(got) === JSON.stringify(want)
  ? ok(m) : bad(`${m}\n      got  ${JSON.stringify(got)}\n      want ${JSON.stringify(want)}`)

const A = 'faaaaaaaa1', B = 'fbbbbbbbb2'
const dir = await mkdtemp(join(tmpdir(), 'oneterm-folders-'))
console.log('\noneterm folder store\n')

try {
  // ── missing, then round-trip ──────────────────────────────────────────────
  const p1 = join(dir, 'nested', 'deeper', 'folders.json')
  const s1 = createFolderStore(p1)
  eq(await s1.load(), [], 'no file loads as an empty list')
  eq(s1.get(), [], 'and get() agrees')
  await s1.save([{ id: A, name: 'Work' }, { id: B, name: 'Home' }])
  eq(s1.get(), [{ id: A, name: 'Work' }, { id: B, name: 'Home' }], 'save updates what get() returns')
  eq(await createFolderStore(p1).load(), [{ id: A, name: 'Work' }, { id: B, name: 'Home' }], 'a new store reads it back (the directory was created)')
  eq((await readdir(join(dir, 'nested', 'deeper'))).sort(), ['folders.json'], 'no temp file is left behind')

  // ── a file we could not read is kept, once ────────────────────────────────
  const p2 = join(dir, 'corrupt.json')
  await writeFile(p2, '{"v":1,"folders":[{"id":"faaaaaaaa1","name":"Precious"}')    // cut off mid-write
  let t = 1000
  const s2 = createFolderStore(p2, () => t++)
  eq(await s2.load(), [], 'a corrupt file loads as an empty list')
  eq((await readdir(dir)).filter(f => f.startsWith('corrupt.json.bad')), [], 'loading alone touches nothing')
  await s2.save([{ id: B, name: 'Fresh' }])
  const bads = (await readdir(dir)).filter(f => f.startsWith('corrupt.json.bad'))
  eq(bads, ['corrupt.json.bad-1000'], 'the first save keeps the unreadable file aside')
  eq(await readFile(join(dir, bads[0]), 'utf8'), '{"v":1,"folders":[{"id":"faaaaaaaa1","name":"Precious"}', 'with its bytes intact')
  eq(await createFolderStore(p2).load(), [{ id: B, name: 'Fresh' }], 'and writes a good file')
  await s2.save([])
  eq((await readdir(dir)).filter(f => f.startsWith('corrupt.json.bad')).length, 1, 'a second save does not make another copy')

  // ── the unreadable file vanishes between load and save ────────────────────
  const p2b = join(dir, 'vanish.json')
  await writeFile(p2b, '{ not json')
  const s2b = createFolderStore(p2b)
  await s2b.load()
  await rm(p2b)
  await s2b.save([{ id: A, name: 'After' }])
  eq(await createFolderStore(p2b).load(), [{ id: A, name: 'After' }], 'a file removed by hand after the load does not make every save fail')

  // ── things that are not a folder file ─────────────────────────────────────
  const p3 = join(dir, 'array.json')
  await writeFile(p3, JSON.stringify(Array.from({ length: 50000 }, (_, i) => ({ id: 'x' + i }))))
  eq(await createFolderStore(p3).load(), [], 'a huge array at the root loads as empty')

  // ── a write that cannot happen says so ────────────────────────────────────
  const blocker = join(dir, 'afile'); await writeFile(blocker, 'x')
  const s4 = createFolderStore(join(blocker, 'sub', 'folders.json'))
  await s4.load()
  let threw = false
  try { await s4.save([{ id: A, name: 'x' }]) } catch { threw = true }
  threw ? ok('an unwritable path rejects instead of pretending') : bad('save swallowed a failure')
  eq(s4.get(), [], 'and the in-memory list is not changed by a failed write')
} finally { await rm(dir, { recursive: true, force: true }) }

console.log(`\n  ${pass} passed, ${fail} failed`)
if (fail) process.exit(1)
console.log('  the folder store holds.\n')
