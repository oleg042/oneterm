/* End to end: the folder routes of a REAL host, on a tmux server of its own.
 *   node test/e2e-folders.mjs
 *
 * It spawns server.mjs on a free port with TMUX_TMPDIR in a fresh directory and
 * HOME in another, so the host sees none of your tabs and writes none of your
 * state (~/.oneterm/agent-state.json, folders.json). The first thing it checks
 * is that the host starts with an EMPTY rail: if your real tabs show up, the
 * isolation failed and it stops before it creates or moves anything. At the end
 * it kills only its own host and its own tmux server (by explicit socket path).
 */
import { spawn, execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, existsSync, readdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const TMUX_BIN = ['/opt/homebrew/bin/tmux', '/usr/local/bin/tmux', '/usr/bin/tmux'].find(existsSync)

let pass = 0, fail = 0
const ok  = m => { console.log(`  \x1b[32m✓\x1b[0m ${m}`); pass++ }
const bad = m => { console.log(`  \x1b[31m✗\x1b[0m ${m}`); fail++ }
const eq = (got, want, m) => JSON.stringify(got) === JSON.stringify(want)
  ? ok(m) : bad(`${m}\n      got  ${JSON.stringify(got)}\n      want ${JSON.stringify(want)}`)

// ── an isolated world ─────────────────────────────────────────────────────────
// /tmp, not os.tmpdir(): the socket path (TMUX_TMPDIR/tmux-<uid>/default) has a
// ~104 character limit and /var/folders/… eats most of it.
const dir = mkdtempSync('/tmp/otf-')
const TMUX_TMP = join(dir, 'tmux'), HOMEDIR = join(dir, 'home'), WORK = join(dir, 'work')
for (const d of [TMUX_TMP, HOMEDIR, WORK]) mkdirSync(d, { recursive: true })   // BEFORE tmux ever runs: a missing dir makes tmux fall back to the REAL server
const SOCK = join(TMUX_TMP, `tmux-${process.getuid()}`, 'default')
const FOLDERS = join(dir, 'folders.json')
const env = { ...process.env, TMUX_TMPDIR: TMUX_TMP, HOME: HOMEDIR, ONETERM_FOLDERS_FILE: FOLDERS }
delete env.TMUX; delete env.TMUX_PANE

const freePort = () => new Promise(r => { const s = createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)) }) })
let port = 0, host = null, hostLog = ''
async function startHost(){
  port = await freePort()
  host = spawn('node', ['server.mjs'], { cwd: ROOT, env: { ...env, PORT: String(port) } })
  hostLog = ''
  host.stdout.on('data', d => hostLog += d); host.stderr.on('data', d => hostLog += d)
  for (let i = 0; i < 100; i++){
    try { if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) return } catch {}
    await new Promise(r => setTimeout(r, 100))
  }
  throw new Error('host did not come up:\n' + hostLog.slice(-800))
}
const stopHost = () => new Promise(r => { if (!host) return r(); host.once('exit', r); host.kill('SIGTERM'); host = null })

const call = async (method, path) => {
  const r = await fetch(`http://127.0.0.1:${port}${path}`, { method })
  let body = null; try { body = await r.json() } catch {}
  return { status: r.status, body }
}
const get = p => call('GET', p), post = p => call('POST', p)
const enc = encodeURIComponent
const list = async () => (await get('/sessions')).body

// readable shapes: "name:folder:G" — folder by name, G when in the test group
const GID = '1.testgrp1'
const label = {}, fname = {}
const shape = async () => (await list()).map(s =>
  `${label[s.id] ?? s.id}:${s.folder ? (fname[s.folder] ?? '?' + s.folder) : ''}:${s.group === GID ? 'G' : s.group ? '?' : ''}`)
const mk = async (name, folder) => {
  const r = await post(`/new?cmd=shell&cwd=${enc(WORK)}` + (folder ? `&folder=${folder}` : ''))
  label[r.body.id] = name; return r.body.id
}
const mkFolder = async name => { const r = await post(`/folder/new?name=${enc(name)}`); fname[r.body.id] = name; return r.body.id }
const idOf = name => Object.keys(label).find(k => label[k] === name)
const order = async (names, groups) => post(`/reorder?ids=${names.map(idOf).join(',')}&groups=${groups.map(g => g ? GID : '').join(',')}`)
const killAll = async () => { for (const s of await list()) await post(`/kill?id=${s.id}`); for (const k of Object.keys(label)) delete label[k] }

console.log('\noneterm folders, end to end (isolated host)\n')
try {
  await startHost()

  // ── the isolation holds, and the shapes of the two reads ──────────────────
  const first = await get('/sessions')
  if (!Array.isArray(first.body) || first.body.length) {
    bad(`isolation FAILED: the test host sees ${JSON.stringify(first.body).slice(0, 120)} — stopping before touching anything`)
    throw new Error('not isolated')
  }
  ok('the test host starts with an empty rail (your real tabs are not in it)')
  const withF = await get('/sessions?folders=1')
  eq([Array.isArray(first.body), Array.isArray(withF.body?.sessions), Array.isArray(withF.body?.folders), Array.isArray(withF.body)], [true, true, true, false],
     'plain /sessions is an array; ?folders=1 is { sessions, folders }')
  for (const r of ['/file', '/folder/new', '/folder/rename', '/folder/delete', '/folder/reorder'])
    eq((await get(r)).status, 405, `GET ${r} is refused (it changes state)`)

  // ── the registry ───────────────────────────────────────────────────────────
  eq((await post('/folder/new?name=')).status, 400, 'a folder with no name is refused')
  eq((await post('/folder/new?name=%20%0A%20')).body, { error: 'bad_name' }, 'a name that is only whitespace is bad_name')
  const W = await mkFolder('Work'), H = await mkFolder('Home')
  eq((await get('/sessions?folders=1')).body.folders.map(f => f.name), ['Work', 'Home'], 'two folders, in the order they were made')
  eq((await post(`/folder/rename?id=fzzzzzzzzz&name=x`)).status, 404, 'renaming a folder that does not exist is 404')
  eq((await post(`/folder/rename?id=nope&name=x`)).status, 400, 'renaming with a malformed id is 400')
  await post(`/folder/reorder?id=${H}&before=${W}`)
  eq((await get('/sessions?folders=1')).body.folders.map(f => f.name), ['Home', 'Work'], 'reorder puts Home before Work')
  await post(`/folder/reorder?id=${H}`)
  eq((await get('/sessions?folders=1')).body.folders.map(f => f.name), ['Work', 'Home'], 'and with no `before` puts it last')

  // names with the row delimiter and a 10 000-character name must not harm the list
  await post(`/folder/rename?id=${W}&name=${enc('a|~|b')}`)
  eq((await get('/sessions?folders=1')).body.folders[0].name, 'a/b', 'the row delimiter in a name becomes a slash')
  const long = await post(`/folder/rename?id=${W}&name=${enc('x'.repeat(10000))}`)
  eq([long.status, (await get('/sessions?folders=1')).body.folders[0].name.length], [200, 40], 'a 10 000-character name is accepted and kept at 40')
  await post(`/folder/rename?id=${W}&name=Work`)

  // ── /new ──────────────────────────────────────────────────────────────────
  await mk('one', W); await mk('two'); await mk('four', 'fzzzzzzzzz')
  const before = (await list()).length
  const badNew = await post(`/new?cmd=shell&cwd=${enc(WORK)}&folder=${enc('../x')}`)
  eq([badNew.status, badNew.body, (await list()).length], [400, { error: 'bad_folder' }, before], 'a malformed folder on /new is 400 and creates nothing')
  eq(await shape(), ['four::', 'two::', 'one:Work:'], 'new tabs: folder= files it; none is Main; an id that names no folder is Main too')
  await killAll()

  // ── filing ────────────────────────────────────────────────────────────────
  // one tab out of a group: it leaves, the other two stay a group — and they
  // are not adjacent in the GLOBAL list, which is fine, groups are per folder
  for (const n of ['x', 'y', 'z']) await mk(n)
  await order(['z', 'y', 'x'], [1, 1, 1])
  eq((await post(`/file?ids=${idOf('y')}&folder=${W}`)).body, { ok: true, changed: true }, '/file answers ok')
  eq(await shape(), ['z::G', 'y:Work:', 'x::G'], 'one tab filed: it leaves its group, the two left keep theirs, the order stands')
  eq((await post(`/file?ids=${idOf('y')}&folder=${W}`)).body, { ok: true, changed: false }, 'filing it where it already is changes nothing')
  await killAll()

  // a whole group goes as a block, keeps its id, and lands above the destination's first tab
  for (const n of ['p', 'q', 'r', 's']) await mk(n)
  await order(['s', 'r', 'q', 'p'], [0, 1, 1, 0])
  await post(`/file?ids=${idOf('s')}&folder=${H}`)
  await post(`/file?ids=${idOf('r')},${idOf('q')}&folder=${H}`)
  eq(await shape(), ['r:Home:G', 'q:Home:G', 's:Home:', 'p::'], 'a 2-tab group filed as a block: same group, above the first tab of the folder')

  // a deleted folder's id is Main, a malformed one writes nothing, an unknown tab writes nothing
  const D = await mkFolder('Doomed')
  await post(`/folder/delete?id=${D}`)
  eq((await post(`/file?ids=${idOf('s')}&folder=${D}`)).status, 200, 'a well-formed id that was deleted is accepted…')
  eq(await shape(), ['r:Home:G', 'q:Home:G', 's::', 'p::'], '…and the tab lands in Main')
  const snap2 = await shape()
  const mal = await post(`/file?ids=${idOf('s')}&folder=${enc('bad id')}`)
  eq([mal.status, mal.body, await shape()], [400, { error: 'bad_folder' }, snap2], 'a malformed folder: 400 bad_folder, nothing written')
  const ghost = await post(`/file?ids=${idOf('s')},sdoesnotexist&folder=${W}`)
  eq([ghost.status, ghost.body, await shape()], [409, { error: 'no_such_tab' }, snap2], 'an unknown tab in the list: 409, and NOT even the real one moved')
  eq((await post(`/file?folder=${W}`)).status, 400, 'no tabs named is 400')

  // a stale window: it filed Y into Work while another window never saw that
  await killAll()
  for (const n of ['x', 'y']) await mk(n)
  await post(`/file?ids=${idOf('y')}&folder=${W}`)                 // window A
  await post(`/file?ids=${idOf('x')}&folder=${W}`)                 // window B, which still thinks Work is empty
  eq(await shape(), ['x:Work:', 'y:Work:'], 'two windows filing into one folder: both tabs end up there, the second on top')

  // deleting a folder returns its tabs to Main in the same read; nothing is closed
  const del = await post(`/folder/delete?id=${W}`)
  const after = (await get('/sessions?folders=1')).body
  eq([del.status, after.folders.map(f => f.name), after.sessions.map(s => s.folder), after.sessions.length],
     [200, ['Home'], [null, null], 2], 'deleting a folder: it is gone, its tabs are in Main in the SAME read, none closed')
  eq((await post(`/folder/delete?id=${W}`)).status, 200, 'deleting it again is a no-op')
  await killAll()

  // ── /branch ───────────────────────────────────────────────────────────────
  // parent a1 in Work with sibling a2 in its group, and a tab of Home sitting
  // BETWEEN them in the global list — the branch must still join the group
  const W2 = await mkFolder('Work2')
  await mk('a2', W2); await mk('b', H); await mk('a1', W2)
  await order(['a1', 'b', 'a2'], [1, 0, 1])
  eq(await shape(), ['a1:Work2:G', 'b:Home:', 'a2:Work2:G'], 'setup: a group split by another folder\'s tab in the global list')
  const br = await post(`/branch?id=${idOf('a1')}`)
  label[br.body.id] = 'new'
  eq(await shape(), ['a1:Work2:G', 'new:Work2:G', 'b:Home:', 'a2:Work2:G'], 'a branch lands in its parent\'s folder, under it, and joins the group (the other folder\'s tab does not hide the group)')
  await killAll()

  // ── deleting a folder whose tabs are spread through the global order ──────
  // a1 and a2 are a group in Work2; m is a Main tab sitting between them in the whole list
  await mk('a2', W2); await mk('m'); await mk('a1', W2)
  await order(['a1', 'm', 'a2'], [1, 0, 1])
  eq(await shape(), ['a1:Work2:G', 'm::', 'a2:Work2:G'], 'setup: a folder\'s group with a Main tab between its members in the global list')
  await post(`/folder/delete?id=${W2}`)
  eq(await shape(), ['a1::G', 'a2::G', 'm::'], 'deleting the folder: its tabs come to Main as one block, so the group is still one run there')
  await killAll()

  // ── a window that is a moment behind cannot leave a split group ──────────
  // Home holds b1,b2 (a group). Window 2 files a1 into Home; window 1, which has not
  // polled yet, still thinks a1 is in Work2 and swaps a1 and a2 inside it.
  const W3 = await mkFolder('Work3')
  await mk('b2', H); await mk('a2', W3); await mk('b1', H); await mk('a1', W3)
  await order(['a1', 'b1', 'a2', 'b2'], [0, 1, 0, 1])
  eq(await shape(), ['a1:Work3:', 'b1:Home:G', 'a2:Work3:', 'b2:Home:G'], 'setup: a group in Home')
  await post(`/file?ids=${idOf('a1')}&folder=${H}`)
  await order(['a2', 'b1', 'a1', 'b2'], [0, 1, 0, 1])                // the stale window's swap, as it would send it
  eq(await shape(), ['a2:Work3:', 'b1:Home:', 'a1:Home:', 'b2:Home:'], 'the host dissolves the group the stale order split, rather than keep half of one')
  await killAll()

  // ── it all survives a restart ─────────────────────────────────────────────
  const names = (await get('/sessions?folders=1')).body.folders.map(f => f.name)
  await stopHost(); await startHost()
  eq((await get('/sessions?folders=1')).body.folders.map(f => f.name), names, 'the folder list is still there after the host restarts')

  // a file we cannot read: start empty, keep the bytes, once, on the first write
  await stopHost()
  const junk = '{"v":1,"folders":[{"id":"faaaaaaaa1","name":"Pre'
  writeFileSync(FOLDERS, junk)
  await startHost()
  eq((await get('/sessions?folders=1')).body.folders, [], 'a corrupt folders file starts as an empty list')
  eq(readdirSync(dir).filter(f => f.includes('.bad-')), [], 'and starting alone leaves it untouched')
  await post('/folder/new?name=Fresh')
  const kept = readdirSync(dir).filter(f => f.startsWith('folders.json.bad-'))
  eq([kept.length, kept.length && readFileSync(join(dir, kept[0]), 'utf8')], [1, junk], 'the first write keeps the unreadable file aside, bytes intact')
  eq((await get('/sessions?folders=1')).body.folders.map(f => f.name), ['Fresh'], 'and writes a good one')
} catch (e) {
  if (e.message !== 'not isolated') bad(`threw: ${e.stack || e}`)
} finally {
  await stopHost().catch(() => {})
  // only OUR socket, named explicitly: this cannot reach the real tmux server
  if (existsSync(SOCK)) try { execFileSync(TMUX_BIN, ['-S', SOCK, 'kill-server'], { stdio: 'ignore' }) } catch {}
  rmSync(dir, { recursive: true, force: true })
}

if (fail && hostLog) console.log('\n  host log (tail):\n' + hostLog.split('\n').slice(-12).map(l => '    ' + l).join('\n'))
console.log(`\n  ${pass} passed, ${fail} failed`)
if (fail) process.exit(1)
console.log('  the folder routes hold.\n')
