#!/usr/bin/env node
/* Sign an extra Claude account into oneterm. "Add account" on the new-session
 * sheet runs this in a tab of its own.
 *
 * `claude setup-token` does the sign-in and prints a one-year token. We read it
 * off the screen and put it in the Keychain, so nobody copies anything. */
import { spawn, execFile, execFileSync } from 'node:child_process'
import { createInterface } from 'node:readline/promises'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { accountsFile, readAccounts, writeAccounts, withAccount, cleanAccountName,
         extractToken, validToken, KEYCHAIN_SERVICE } from '../accounts.mjs'

const TMUX = process.env.ONETERM_TMUX || 'tmux'
const PANE = process.env.TMUX_PANE
/* The token is printed on screen. Whichever way this ends once a sign-in has
   finished, it is wiped, scrollback included: a failed save must not leave it
   there, and neither must a token we failed to read. */
let token = null, onScreen = false
const wipe = () => {
  process.stdout.write('\x1b[H\x1b[2J\x1b[3J')
  if (PANE) try { execFileSync(TMUX, ['clear-history', '-t', PANE]) } catch {}
}
const die = msg => { if (onScreen) wipe(); console.error(`\n[oneterm] ${msg}`); process.exit(1) }

const file = accountsFile()
try { readAccounts(file, { strict: true }) }
catch { die(`${file} is not readable JSON. Fix or delete it, then try again.`) }

const ask = async (question, opts = {}) => {
  const rl = createInterface({ input: process.stdin, output: process.stdout, ...opts })
  try { return await rl.question(question) } finally { rl.close() }
}

const name = cleanAccountName(await ask('Name for this account (e.g. Client): '))
if (!name) die('no name, nothing added.')
console.log(`\nA sign-in page opens in your browser. It is probably signed in to your MAIN account:\n` +
            `switch it to the "${name}" account BEFORE you authorize.\n`)

/* Its own config folder, so signing in cannot touch the main login. */
const scratch = mkdtempSync(join(tmpdir(), 'oneterm-signin-'))
const env = { ...process.env, CLAUDE_CONFIG_DIR: scratch }
for (const k of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL',
                 'CLAUDE_CODE_OAUTH_TOKEN']) delete env[k]

/* Sampled while it runs as well as after: if the sign-in screen is cleared on
   exit, the last sample before that still has the token. */
const grab = () => new Promise(done => {
  if (!PANE) return done()
  execFile(TMUX, ['capture-pane', '-p', '-J', '-S', '-300', '-t', PANE], (err, out) => {
    if (!err) token = extractToken(out) ?? token
    done()
  })
})

process.on('SIGINT', () => {})                    // ctrl-C ends the sign-in, we still tidy up
const child = spawn('claude', ['setup-token'], { stdio: 'inherit', env })
const timer = setInterval(grab, 250)
const code = await new Promise(done => {
  child.on('error', () => done(127))
  child.on('exit', c => done(c ?? 1))
})
clearInterval(timer)
await grab()
onScreen = code === 0 || !!token
rmSync(scratch, { recursive: true, force: true })

if (!token) {
  if (code !== 0) die('the sign-in did not finish, nothing added.')
  execFileSync('stty', ['-echo'], { stdio: 'inherit' })
  try {
    token = (await ask('\nCould not read the token off the screen. Paste it here (hidden), then Enter: ',
                       { terminal: false })).replace(/\s+/g, '')
  } finally { execFileSync('stty', ['echo'], { stdio: 'inherit' }) }
  if (!validToken(token)) die('that is not a setup token, nothing added.')
}

let list = []                                              // again: another tab may have added one
try { list = readAccounts(file, { strict: true }) }
catch { die(`${file} is not readable JSON. Fix or delete it, then add the account again.`) }
const next = withAccount(list, name, 'a' + Date.now().toString(36))
// over stdin, so the token never shows in the process list
// A failure here must reach die() below, not throw past it with the token still up.
try { execFileSync('security', ['-i'], { input: `add-generic-password -U -s ${KEYCHAIN_SERVICE} -a ${next.id} -w ${token}\n`,
                                         stdio: ['pipe', 'ignore', 'ignore'] }) } catch {}
let saved = ''
try { saved = execFileSync('security', ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', next.id, '-w'],
                           { encoding: 'utf8' }).trim() } catch {}
if (saved !== token) die('the Keychain did not keep the token, nothing added.')
try { writeAccounts(file, next.list) } catch (e) { die(`could not write ${file} (${e.code ?? e.message}).`) }

wipe()
console.log(`[oneterm] "${name}" added. Pick it under Claude on the new-session sheet (⌘E).\n` +
            `You can close this tab.`)
