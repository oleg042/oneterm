#!/usr/bin/env node
/* Extra Claude accounts: the registry file, reading a token off the sign-in
 * screen, and the launcher that decides whose quota a tab spends.
 *   node test/accounts.test.mjs */
import { mkdtempSync, writeFileSync, chmodSync, rmSync, readFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { validAccount, cleanAccountName, readAccounts, writeAccounts, withAccount,
         extractToken, validToken } from '../accounts.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
let pass = 0, fail = 0
const ok  = m => { pass++; console.log(`  \x1b[32m✓\x1b[0m ${m}`) }
const bad = m => { fail++; console.log(`  \x1b[31m✗\x1b[0m ${m}`) }
const eq = (got, want, m) => JSON.stringify(got) === JSON.stringify(want)
  ? ok(m) : bad(`${m}\n      got  ${JSON.stringify(got)}\n      want ${JSON.stringify(want)}`)

const dir = mkdtempSync(join(tmpdir(), 'ot-acct-'))
const file = join(dir, 'sub', 'accounts.json')

console.log('\n1. ids and names')
eq(validAccount('amc1x2y3'), true, 'a minted id passes')
eq(['', 'a1', 'x12345', 'a1234; rm -rf ~', "a1234'", undefined].some(validAccount), false,
   'nothing else does: the id lands on a command line')
eq(cleanAccountName('  Client\n\tco  '), 'Client co', 'control characters and runs of space collapse')
eq(cleanAccountName('x'.repeat(60)).length, 24, 'a long name is cut')

console.log('\n2. the registry file')
eq(readAccounts(file), [], 'no file is no accounts')
writeAccounts(file, [{ id: 'aaaaa1', name: 'Client' }])
eq(readAccounts(file), [{ id: 'aaaaa1', name: 'Client' }], 'round trip, folder created')
writeFileSync(file, JSON.stringify([{ id: 'bad id', name: 'x' }, { id: 'aaaaa2', name: '' },
                                    { id: 'aaaaa3', name: 'ok', token: 'leak' }]))
eq(readAccounts(file), [{ id: 'aaaaa3', name: 'ok' }], 'junk rows and extra fields are dropped')
writeFileSync(file, '{not json')
eq(readAccounts(file), [], 'a broken file reads as empty for the page')
let threw = false
try { readAccounts(file, { strict: true }) } catch { threw = true }
eq(threw, true, '…but a writer is told, so it cannot overwrite the other accounts')

console.log('\n3. adding')
const one = withAccount([], 'Client', 'aaaaa1')
eq(one, { id: 'aaaaa1', list: [{ id: 'aaaaa1', name: 'Client' }] }, 'a new name is appended')
const again = withAccount(one.list, 'client', 'aaaaa9')
eq(again, { id: 'aaaaa1', list: [{ id: 'aaaaa1', name: 'client' }] },
   'the same name again keeps its id: signing in again replaces the token')

console.log('\n4. reading the token off the screen')
const TOK = 'sk-ant-oat01-' + 'Ab3_-'.repeat(19)
eq(validToken(TOK), true, 'sample token is the right shape')
const screen = (...mid) => ['✓ Long-lived authentication token created successfully!', '',
  'Your OAuth token (valid for 1 year):', '', ...mid, '',
  "Store this token securely. You won't be able to see it again.", '',
  'Use this token by setting: export CLAUDE_CODE_OAUTH_TOKEN=<token>'].join('\n')
eq(extractToken(screen(TOK)), TOK, 'on one line')
eq(extractToken(screen(TOK.slice(0, 60), TOK.slice(60))), TOK, 'hard-wrapped over two lines')
eq(extractToken(screen(' ' + TOK.slice(0, 40), ' ' + TOK.slice(40, 80), ' ' + TOK.slice(80))), TOK,
   'indented and wrapped over three')
eq(extractToken(screen(TOK.slice(0, 40))), null, 'a cut-off token is refused, not saved')
eq(extractToken('export CLAUDE_CODE_OAUTH_TOKEN=<token>'), null, 'the placeholder is not a token')
eq(extractToken(''), null, 'an empty screen')

console.log('\n5. the launcher')
const bin = join(dir, 'bin')
execFileSync('mkdir', ['-p', bin])
const fake = (name, body) => { writeFileSync(join(bin, name), '#!/bin/sh\n' + body); chmodSync(join(bin, name), 0o755) }
fake('security', 'case "$*" in *"-a aaaaa1 "*) echo the-token ;; *"-a aaaaa3 "*) exit 51 ;; *) exit 44 ;; esac\n')
fake('claude', 'echo "tok=$CLAUDE_CODE_OAUTH_TOKEN acct=$ONETERM_ACCOUNT key=${ANTHROPIC_API_KEY-unset} base=${ANTHROPIC_BASE_URL-unset} args=$*"\n')
const launch = (...args) => {
  try {
    return { out: execFileSync('sh', [join(ROOT, 'bin/claude-account.sh'), ...args], { encoding: 'utf8',
      env: { PATH: `${bin}:/usr/bin:/bin`, ANTHROPIC_API_KEY: 'k', ANTHROPIC_BASE_URL: 'u' } }).trim(), code: 0 }
  } catch (e) { return { out: String(e.stdout).trim(), code: e.status } }
}
eq(launch('aaaaa1', '--resume', 'abc').out,
   'tok=the-token acct=aaaaa1 key=unset base=unset args=--resume abc',
   'hands claude that account\'s token, no API key, and the args')
const missing = launch('aaaaa2')
eq([missing.code, missing.out.includes('tok=')], [1, false],
   'no saved token: claude never starts, so nothing runs on the wrong account')
eq(missing.out.includes('Add it again'), true, 'and it says to add the account again')
const denied = launch('aaaaa3')
eq([denied.code, denied.out.includes('tok='), denied.out.includes('Keychain would not')], [1, false, true],
   'a Keychain that says no is told apart from a missing sign-in, and claude still never starts')

console.log('\n6. the token stays out of the repo\'s own files')
eq(/sk-ant-oat\d\d-[A-Za-z0-9_-]{20}/.test(readFileSync(join(ROOT, 'bin/add-account.mjs'), 'utf8')), false,
   'no token literal shipped')

rmSync(dir, { recursive: true, force: true })
console.log(`\n─────────────────────────────\n  ${pass} passed, ${fail} failed\n`)
process.exit(fail ? 1 : 0)
