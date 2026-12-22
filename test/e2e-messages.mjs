/* End to end: the /messages and /scroll-to routes of a REAL host, on a tmux
 * server and HOME of their own.   node test/e2e-messages.mjs
 * (Same isolated world as test/e2e-now.mjs: it stops before touching anything
 * if it sees a real tab.) */
import { spawn, execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, existsSync, writeFileSync, appendFileSync, rmSync } from 'node:fs'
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

const dir = mkdtempSync('/tmp/otm-')
const TMUX_TMP = join(dir, 'tmux'), HOMEDIR = join(dir, 'home'), WORK = join(dir, 'work')
for (const d of [TMUX_TMP, HOMEDIR, WORK]) mkdirSync(d, { recursive: true })
const SOCK = join(TMUX_TMP, `tmux-${process.getuid()}`, 'default')
const FOLDERS = join(dir, 'folders.json'), NOWF = join(dir, 'now.json')
const SNAP = join(dir, 'tabs.json'), AGENT_STATE = join(dir, 'agent-state.json')
const TRANSCRIPT = join(WORK, 'transcript.jsonl')
const env = { ...process.env, TMUX_TMPDIR: TMUX_TMP, HOME: HOMEDIR,
  ONETERM_FOLDERS_FILE: FOLDERS, ONETERM_NOW_FILE: NOWF,
  ONETERM_SNAPSHOT_FILE: SNAP, ONETERM_AGENT_STATE_FILE: AGENT_STATE,
  ONETERM_ACCOUNTS_FILE: join(dir, 'accounts.json') }
delete env.TMUX; delete env.TMUX_PANE
const tmux = args => execFileSync(TMUX_BIN, ['-u', ...args], { env, stdio: 'ignore' })

const SID = 'smsgtest1'
const lines = [
  { type: 'user', message: { role: 'user', content: 'first prompt' }, timestamp: '2026-12-22T10:00:00Z' },
  { type: 'assistant', message: { role: 'assistant', content: 'working' } },
  { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: 'ok' }] }, timestamp: '2026-12-22T10:00:01Z' },
  { type: 'user', message: { role: 'user', content: '<command-name>/compact</command-name>' }, timestamp: '2026-12-22T10:00:02Z' },
  { type: 'user', message: { role: 'user', content: '[Request interrupted by user]' }, timestamp: '2026-12-22T10:00:03Z' },
  { type: 'user', message: { role: 'user', content: 'second prompt' }, timestamp: '2026-12-22T10:00:04Z' },
  { type: 'attachment', attachment: { type: 'queued_command', commandMode: 'prompt', humanTurn: true,
      prompt: 'queued while busy' }, timestamp: '2026-12-22T10:00:05Z' },
  { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Opened [the PR](https://github.com/o/r/pull/7).' }] }, timestamp: '2026-12-22T10:00:06Z' },
  { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Bash', input: { command: 'curl https://tool-call.com', note: '"type":"text"' } }] } },
  { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: 'https://tool-output.com' }] } },
  { type: 'assistant', isSidechain: true, message: { role: 'assistant', content: [{ type: 'text', text: 'https://subagent.com' }] } },
]
writeFileSync(TRANSCRIPT, lines.map(x => JSON.stringify(x)).join('\n') + '\n')
writeFileSync(AGENT_STATE, JSON.stringify({
  [SID]: { at: Date.now(), transcript: TRANSCRIPT, agents: { '11111111-1111-1111-1111-111111111111': { working: false, at: Date.now() } } },
}))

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

console.log('\noneterm messages, end to end (isolated host)\n')
try {
  await startHost()
  const first = await get('/sessions')
  if (!Array.isArray(first.body) || first.body.length) {
    bad(`isolation FAILED: the test host sees ${JSON.stringify(first.body).slice(0, 120)} — stopping before touching anything`)
    throw new Error('not isolated')
  }
  ok('the test host starts with an empty rail (your real tabs are not in it)')

  // A fake Claude tab (a shell pane labelled as claude) with its transcript.
  // The isolation check above pruned any hook state for a session that did
  // not exist yet, so report this session the way the SessionStart hook does.
  tmux(['new-session', '-d', '-s', `oneterm_${SID}`, '-c', WORK, '/bin/cat'])
  for (const [k, v] of [['@oneterm_cmd', 'claude'], ['@oneterm_cwd', WORK], ['@oneterm_label', 'Messages E2E'], ['@oneterm_order', '0']])
    tmux(['set-option', '-t', `oneterm_${SID}`, k, v])
  await fetch(`http://127.0.0.1:${port}/agent-event`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: SID, action: 'session', claudeSession: '11111111-1111-1111-1111-111111111111', transcript: TRANSCRIPT }),
  })
  await new Promise(r => setTimeout(r, 800))          // let the 700ms /sessions cache expire

  const visible = await get('/sessions')
  eq(visible.body.map(s => [s.id, s.cmd]), [[SID, 'claude']], 'the fake Claude tab is in the rail')
  const [a, b] = await Promise.all([get(`/messages?id=${SID}`), get(`/messages?id=${SID}`)])
  eq([a.status, a.body.messages?.length], [200, 3], 'prompts are listed, plumbing filtered out')
  eq(a.body.messages.map(m => m.preview), ['first prompt', 'second prompt', 'queued while busy'],
    'previews are the real prompts, including the queued one')
  eq(a.body.total, 3, 'total counts every parsed prompt')
  eq(b.body.messages?.length, 3, 'two concurrent first requests do not duplicate the prompt list')
  eq(b.body.messages.map(m => m.preview), ['first prompt', 'second prompt', 'queued while busy'],
    'the second concurrent answer is identical')

  eq(a.body.links, [{ url: 'https://github.com/o/r/pull/7', title: 'the PR', at: Date.parse('2026-12-22T10:00:06Z'), you: false }],
    "links come from Claude's reply, not from tool calls, tool output or subagents")
  eq(b.body.links, a.body.links, 'and once each, however many ask at the same time')

  eq((await get('/messages?id=nope')).status, 404, 'an unknown session is 404')
  eq((await get('/scroll-to')).status, 405, 'GET /scroll-to is refused (it changes the pane)')
  eq((await post(`/scroll-to?id=${SID}&i=99`)).status, 404, 'an out-of-range prompt index is 404')
  eq((await post(`/scroll-to?id=${SID}&i=-1`)).status, 404, 'a negative index is 404')
  eq((await post('/scroll-cancel')).body, { ok: true }, 'scroll-cancel answers ok')
  eq((await post(`/scroll-to?id=${SID}&i=abc`)).status, 404, 'a non-numeric index is 404')

  appendFileSync(TRANSCRIPT, Array.from({ length: 110 }, (_, i) => JSON.stringify(
    { type: 'user', message: { role: 'user', content: 'later prompt ' + i }, timestamp: '2026-12-22T11:00:00Z' })).join('\n') + '\n')
  appendFileSync(TRANSCRIPT, Array.from({ length: 105 }, (_, i) => JSON.stringify(
    { type: 'user', message: { role: 'user', content: 'look at https://a.com/' + i }, timestamp: '2026-12-22T11:00:00Z' })).join('\n').slice(0, -20))
  const half = (await get(`/messages?id=${SID}`)).body
  eq([half.links.length, half.links.at(-1).url, half.links.at(-1).you], [100, 'https://a.com/103', true],
    'new links are added as they are written, newest 100 listed; a half-written line waits')
  writeFileSync(TRANSCRIPT, [...lines, ...Array.from({ length: 110 }, (_, i) => (
    { type: 'user', message: { role: 'user', content: 'later prompt ' + i }, timestamp: '2026-12-22T11:00:00Z' }))].map(x => JSON.stringify(x)).join('\n') + '\n')
  const long = (await get(`/messages?id=${SID}`)).body
  eq(long.links.length, 1, 'a transcript that was rewritten shorter starts the links over')
  eq([long.messages.length, long.total], [100, 113], 'a long conversation lists its newest 100 of 113')
  eq([long.messages[0].i, long.messages.at(-1).i], [13, 112], 'each carries its number in the conversation')
  eq((await post(`/scroll-to?id=${SID}&i=5`)).status, 404, 'a prompt that left the list is 404, not its neighbour')
} catch (e) {
  if (e.message !== 'not isolated') bad(`threw: ${e.stack || e}`)
} finally {
  await stopHost().catch(() => {})
  if (existsSync(SOCK)) try { execFileSync(TMUX_BIN, ['-S', SOCK, 'kill-server'], { stdio: 'ignore' }) } catch {}
  rmSync(dir, { recursive: true, force: true })
}

if (fail && hostLog) console.log('\n  host log (tail):\n' + hostLog.split('\n').slice(-12).map(l => '    ' + l).join('\n'))
console.log(`\n  ${pass} passed, ${fail} failed`)
if (fail) process.exit(1)
console.log('  the messages routes hold.\n')
