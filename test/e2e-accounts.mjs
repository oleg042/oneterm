/* End to end: extra accounts on a REAL host with a tmux server of its own.
 *   node test/e2e-accounts.mjs
 *
 * `claude` and `security` are fakes first on the tab's PATH, so nothing signs
 * in, nothing touches your Keychain and no model is called. HOME, the tmux
 * server and the accounts file are all throwaway; if your real tabs show up it
 * stops before creating anything. `--keep` leaves the host running (and prints
 * its URL) for a look at the page; ctrl-C ends it.
 */
import { spawn, execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, existsSync, readFileSync, writeFileSync, chmodSync, rmSync, realpathSync } from 'node:fs'
import { createServer } from 'node:net'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const TMUX_BIN = ['/opt/homebrew/bin/tmux', '/usr/local/bin/tmux', '/usr/bin/tmux'].find(existsSync)
const KEEP = process.argv.includes('--keep')

let pass = 0, fail = 0
const ok  = m => { console.log(`  \x1b[32m✓\x1b[0m ${m}`); pass++ }
const bad = m => { console.log(`  \x1b[31m✗\x1b[0m ${m}`); fail++ }
const eq = (got, want, m) => JSON.stringify(got) === JSON.stringify(want)
  ? ok(m) : bad(`${m}\n      got  ${JSON.stringify(got)}\n      want ${JSON.stringify(want)}`)
const sleep = ms => new Promise(r => setTimeout(r, ms))

const dir = realpathSync(mkdtempSync('/tmp/ota-'))       // short: tmux socket paths are limited
const TMUX_TMP = join(dir, 'tmux'), HOMEDIR = join(dir, 'home'), WORK = join(dir, 'work'), BIN = join(dir, 'bin')
for (const d of [TMUX_TMP, HOMEDIR, WORK, BIN]) mkdirSync(d, { recursive: true })   // BEFORE tmux runs: a missing dir means the REAL server
const SOCK = join(TMUX_TMP, `tmux-${process.getuid()}`, 'default')
const ACCOUNTS = join(dir, 'accounts.json'), KEYS = join(dir, 'keys')
const TOKEN = 'sk-ant-oat01-' + 'Fake0_-'.repeat(14)

const fake = (name, body) => { writeFileSync(join(BIN, name), body); chmodSync(join(BIN, name), 0o755) }
fake('security', `#!/bin/bash
args="$*"; [ "$1" = "-i" ] && read -r args
id=$(sed -n 's/.* -a \\([a-z0-9]*\\).*/\\1/p' <<<"$args ")
case "$args" in
  add-generic-password*)  [ -e "${dir}/deny" ] && exit 51     # a Keychain that refuses the save
                          printf '%s' "\${args##* -w }" > "${KEYS}-$id" ;;
  find-generic-password*) cat "${KEYS}-$id" 2>/dev/null || exit 44 ;;
esac
`)
fake('claude', `#!/bin/bash
if [ "$1" = setup-token ]; then
  printf 'Your OAuth token (valid for 1 year):\\n\\n%s\\n\\nStore this token securely.\\n' '${TOKEN}'
  sleep 3; exit 0          # a real screen shows it for as long as you look at it
fi
echo "FAKE tok=\${CLAUDE_CODE_OAUTH_TOKEN:-none} acct=\${ONETERM_ACCOUNT:-main} args=$*"
exec -a claude /bin/sleep 600
`)
// a login shell rebuilds PATH, so the fakes have to be put first from inside it
writeFileSync(join(HOMEDIR, '.zprofile'), `export PATH="${BIN}:$PATH"\n`)
writeFileSync(join(HOMEDIR, '.zshrc'), '')

const env = { ...process.env, SHELL: '/bin/zsh', TMUX_TMPDIR: TMUX_TMP, HOME: HOMEDIR, ZDOTDIR: HOMEDIR,
              ONETERM_ACCOUNTS_FILE: ACCOUNTS, ONETERM_FOLDERS_FILE: join(dir, 'folders.json') }
for (const k of ['TMUX', 'TMUX_PANE', 'ANTHROPIC_API_KEY', 'CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_OAUTH_TOKEN', 'ONETERM_ACCOUNT']) delete env[k]

const freePort = () => new Promise(r => { const s = createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)) }) })
const port = await freePort()
let hostLog = ''
const host = spawn('node', ['server.mjs'], { cwd: ROOT, env: { ...env, PORT: String(port) } })
host.stdout.on('data', d => hostLog += d); host.stderr.on('data', d => hostLog += d)

const call = async (method, path, body) => {
  const r = await fetch(`http://127.0.0.1:${port}${path}`, { method, body: body && JSON.stringify(body) })
  let out = null; try { out = await r.json() } catch {}
  return { status: r.status, body: out }
}
const get = p => call('GET', p), post = (p, b) => call('POST', p, b)
const enc = encodeURIComponent
const tm = (...a) => execFileSync(TMUX_BIN, ['-S', SOCK, ...a], { encoding: 'utf8' })
const screen = id => tm('capture-pane', '-p', '-J', '-S', '-200', '-t', 'oneterm_' + id)
const opt = (id, k) => tm('show-options', '-qv', '-t', 'oneterm_' + id, k).trim()
const until = async (fn, ms = 8000) => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(150)) { try { const v = fn(); if (v) return v } catch {} }
  return null
}
const row = async id => (await get('/sessions')).body.find(s => s.id === id)

console.log('\noneterm accounts, end to end (isolated host)\n')
try {
  for (let i = 0; i < 100; i++) { try { if ((await get('/health')).status === 200) break } catch {} await sleep(100) }
  const first = await get('/sessions')
  if (!Array.isArray(first.body) || first.body.length) { bad('isolation FAILED, stopping'); throw new Error('not isolated') }
  ok('the test host starts with an empty rail')
  eq((await get('/accounts/add')).status, 405, 'GET /accounts/add is refused (it changes state)')
  eq((await get('/sessions?folders=1')).body.accounts, [], 'no accounts yet')

  // ── adding ───────────────────────────────────────────────────────────────
  const add = (await post('/accounts/add?cols=200&rows=30')).body.id
  // poll like an open page does: the state log is written by /sessions
  let polling = true
  const poller = (async () => { while (polling) { await get('/sessions').catch(() => {}); await sleep(200) } })()
  await until(() => screen(add).includes('Name for this account'))
  tm('send-keys', '-t', 'oneterm_' + add, 'Client', 'Enter')
  const added = await until(() => screen(add).includes('"Client" added'), 12000)
  polling = false; await poller
  added ? ok('the sign-in tab saves the account') : bad('sign-in tab said:\n' + screen(add))
  const [acct] = JSON.parse(readFileSync(ACCOUNTS, 'utf8'))
  eq(readFileSync(`${KEYS}-${acct.id}`, 'utf8'), TOKEN, 'the token read off the screen is the one in the keychain')
  eq(screen(add).includes('sk-ant'), false, 'and it is wiped from the tab, scrollback included')
  eq(readFileSync(ACCOUNTS, 'utf8').includes('sk-ant'), false, 'the accounts file holds no token')
  await sleep(2500)                                       // past a few polls: the state log writes on flips
  // any piece of it: the log cuts each line to its END, so the prefix is the first thing to go
  eq(hostLog.includes(TOKEN.slice(-24)) || hostLog.includes('Fake0_-Fake0_-Fake0_'), false,
     'the host log holds no part of the token')
  const state = (await get('/sessions?folders=1')).body
  eq(state.accounts, [{ id: acct.id, name: 'Client' }], 'the page is told the name and id only')

  // ── a save that fails still takes the token off the screen ───────────────
  writeFileSync(join(dir, 'deny'), '')
  const add2 = (await post('/accounts/add?cols=200&rows=30')).body.id
  await until(() => screen(add2).includes('Name for this account'))
  tm('send-keys', '-t', 'oneterm_' + add2, 'Locked', 'Enter')
  const refused = await until(() => screen(add2).includes('did not keep the token'), 12000)
  refused ? ok('a Keychain that refuses the save is reported') : bad('sign-in tab said:\n' + screen(add2))
  eq(screen(add2).includes('Fake0_-Fake0_'), false, 'and the token is wiped anyway, scrollback included')
  eq(JSON.parse(readFileSync(ACCOUNTS, 'utf8')).map(a => a.name), ['Client'], 'and no account is added')
  rmSync(join(dir, 'deny'))

  // ── opening ──────────────────────────────────────────────────────────────
  const on = (await post(`/new?cmd=claude&account=${acct.id}&cwd=${enc(WORK)}&cols=200&rows=30`)).body.id
  const line = await until(() => screen(on).match(/FAKE [^\n]*/)?.[0])
  eq(line, `FAKE tok=${TOKEN} acct=${acct.id} args=`, 'a tab on that account gets its token')
  eq([opt(on, '@oneterm_account'), (await row(on)).account], [acct.id, acct.id], 'and is marked with it')
  const main = (await post(`/new?cmd=claude&cwd=${enc(WORK)}&cols=200&rows=30`)).body.id
  eq(await until(() => screen(main).match(/FAKE [^\n]*/)?.[0]), 'FAKE tok=none acct=main args=', 'a plain Claude tab is the main login')
  eq((await row(main)).account, null, 'with no account mark')
  eq((await post(`/new?cmd=claude&account=anope999&cwd=${enc(WORK)}`)).body, { error: 'no_such_account' },
     'an unknown account is refused, never swapped for the main one')
  eq((await post(`/new?cmd=claude&account=${enc("x; rm -rf /")}&cwd=${enc(WORK)}`)).status, 400, 'so is anything odd')

  // ── branching stays on the parent's account ──────────────────────────────
  const conv = '11111111-2222-3333-4444-555555555555'
  const projects = join(HOMEDIR, '.claude', 'projects', 'p')
  mkdirSync(projects, { recursive: true })
  const transcript = join(projects, conv + '.jsonl')
  writeFileSync(transcript, JSON.stringify({ sessionId: conv, cwd: WORK, type: 'user', uuid: 'u1',
                                             message: { content: 'hello' } }) + '\n')
  await post('/agent-event', { id: on, action: 'session', claudeSession: conv, transcript })
  const br = (await post(`/branch?id=${on}&cols=200&rows=30`)).body.id
  eq(await until(() => screen(br).match(/FAKE [^\n]*/)?.[0]),
     `FAKE tok=${TOKEN} acct=${acct.id} args=--resume ${conv} --fork-session`, 'a branch runs on the same account')
  eq(opt(br, '@oneterm_account'), acct.id, 'and is marked with it')

  // ── each account's meters are its own ────────────────────────────────────
  const resets = Math.round(Date.now() / 1000) + 3600
  await post('/agent-event', { id: main, action: 'status', ctxPct: 1, limits: { five_hour: { pct: 11, resets } } })
  await post('/agent-event', { id: on, action: 'status', ctxPct: 1, account: acct.id, limits: { five_hour: { pct: 77, resets } } })
  await sleep(1500)
  eq([(await row(main)).limits.five_hour.pct, (await row(on)).limits.five_hour.pct], [11, 77], 'main reads 11%, Client reads 77%')

  // ── claude exiting leaves a plain shell ──────────────────────────────────
  // End the agent ALONE, as a real exit does. Ctrl-C here would signal the wrapper shell too: the fake is
  // an ordinary program, while Claude Code reads Ctrl-C as a keypress.
  const wrapper = tm('display-message', '-p', '-t', 'oneterm_' + on, '#{pane_pid}').trim()
  process.kill(Number(execFileSync('pgrep', ['-P', wrapper], { encoding: 'utf8' }).trim()), 'SIGTERM')
  await until(() => screen(on).includes('MAIN login'))
  screen(on).includes('MAIN login') ? ok('the exit message warns that plain claude is the main login') : bad(screen(on))
  eq(opt(on, '@oneterm_account'), '', 'the account mark is dropped with the agent')

  if (KEEP) {
    console.log(`\n  looking: http://127.0.0.1:${port}/   (ctrl-C to end)\n`)
    await new Promise(r => { process.on('SIGINT', r); process.on('SIGTERM', r) })
  }
} catch (e) {
  if (e.message !== 'not isolated') bad(`threw: ${e.stack || e}`)
} finally {
  host.kill('SIGTERM')
  // only OUR socket, named explicitly: this cannot reach the real tmux server
  if (existsSync(SOCK)) try { execFileSync(TMUX_BIN, ['-S', SOCK, 'kill-server'], { stdio: 'ignore' }) } catch {}
  rmSync(dir, { recursive: true, force: true })
}

if (fail && hostLog) console.log('\n  host log (tail):\n' + hostLog.split('\n').slice(-12).map(l => '    ' + l).join('\n'))
console.log(`\n  ${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
