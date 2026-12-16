/* End to end: the Now routes of a REAL host, on a tmux server of its own.
 *   node test/e2e-now.mjs
 * (Same isolated world as test/e2e-folders.mjs: its own tmux server, HOME and
 * state files, and it stops before touching anything if it sees a real tab.)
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
const FOLDERS = join(dir, 'folders.json'), NOWF = join(dir, 'now.json')
const env = { ...process.env, TMUX_TMPDIR: TMUX_TMP, HOME: HOMEDIR, ONETERM_FOLDERS_FILE: FOLDERS, ONETERM_NOW_FILE: NOWF }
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

console.log('\noneterm Now, end to end (isolated host)\n')
try {
  await startHost()
  const first = await get('/sessions')
  if (!Array.isArray(first.body) || first.body.length) {
    bad(`isolation FAILED: the test host sees ${JSON.stringify(first.body).slice(0, 120)} — stopping before touching anything`)
    throw new Error('not isolated')
  }
  ok('the test host starts with an empty rail (your real tabs are not in it)')
  const now = async () => (await get('/sessions?folders=1')).body.now
  eq(await now(), [], '?folders=1 carries `now`, empty to begin with')
  for (const r of ['/now/add', '/now/drop', '/now/order'])
    eq((await get(r)).status, 405, `GET ${r} is refused (it changes state)`)
  eq((await post('/now/add?ids=')).status, 400, 'no ids is 400')
  eq((await post('/now/add?ids=oneterm_x')).status, 400, 'an id that is not a tab id is 400')
  eq((await post('/now/add?ids=szzzz9')).status, 409, 'a tab that does not exist is 409')

  const W = await mkFolder('Work')
  const a = await mk('a', W), b = await mk('b'), c = await mk('c', W), d = await mk('d')
  await order(['a', 'b', 'c', 'd'], [false, false, false, false])
  const layout = async () => JSON.stringify(await shape())
  const L0 = await layout()

  let r = await post(`/now/add?ids=${a}`)
  eq([r.status, r.body.now], [200, [a]], 'add puts a tab in Now')
  await post(`/now/add?ids=${d},${c}`)
  eq(await now(), [d, c, a], 'more land at the top, in the order given')
  eq(await layout(), L0, 'adding moves no tab: folders and the rail order are untouched')
  r = await post(`/now/add?ids=${a}`)
  eq([r.body.changed, await now()], [false, [d, c, a]], 'adding a tab already there changes nothing')
  await post(`/now/add?ids=${b}&after=${c}`)
  eq(await now(), [d, c, b, a], '`after` puts it under that tab (a branch under its parent)')

  r = await post(`/now/order?ids=${a},${b},${c},${d}`)
  eq([r.status, await now()], [200, [a, b, c, d]], 'order is Now\'s own order')
  eq(await layout(), L0, 'and reordering Now moves no tab in the rail')
  eq((await post(`/now/order?ids=${a},${a}`)).status, 400, 'a repeated id is refused')
  eq(await now(), [a, b, c, d], '…and Now is as it was')
  eq((await post(`/now/order?ids=${a},${b}`)).status, 200, 'an order of some of Now is fine (the rest keep a place after)')
  await post(`/now/order?ids=${a},${b},${c},${d}`)
  const off = await mk('off')
  eq([(await post(`/now/order?ids=${off},${a}`)).status, await now()], [409, [a, b, c, d]],
     'an order naming a tab not in Now (a stale list) is refused, and changes nothing')
  await post(`/kill?id=${off}`); delete label[off]

  await post(`/now/drop?ids=${b}`)
  eq(await now(), [a, c, d], 'drop takes it out of Now…')
  eq((await list()).some(s => s.id === b), true, '…and the tab is still open')
  eq(await layout(), L0, '…in the folder and place it had')

  await post(`/kill?id=${c}`)
  await post(`/now/add?ids=${b}`)
  eq(await now(), [b, a, d], 'a tab that was closed is pruned on the next write')
  eq(JSON.parse(readFileSync(NOWF, 'utf8')).ids, [b, a, d], 'the list is on disk')
  for (const s of await list()) await post(`/kill?id=${s.id}`)
  eq([(await post(`/now/drop?ids=${a}`)).status, JSON.parse(readFileSync(NOWF, 'utf8')).ids], [409, [b, a, d]],
     'with no tab at all (what a failed tmux read looks like) a write is refused, never prunes Now to nothing')

  await stopHost(); await startHost()
  eq(await now(), [b, a, d], 'and it survives a host restart')
  eq((await get('/now.mjs')).status, 200, 'the page can load /now.mjs')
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
console.log('  the Now routes hold.\n')
