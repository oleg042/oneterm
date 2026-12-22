/* Extra Claude subscriptions.
 *
 * The MAIN login is Claude Code's own and is not listed here. Every other
 * account is a name in ~/.oneterm/accounts.json plus a `claude setup-token`
 * token in the macOS Keychain; a tab on that account gets the token in
 * CLAUDE_CODE_OAUTH_TOKEN (bin/claude-account.sh), so settings, memory, hooks
 * and conversation history stay shared. The token is never in the file, in
 * tmux, or sent to the page. */
import { readFileSync, writeFileSync, mkdirSync, renameSync } from 'node:fs'
import { dirname, join } from 'node:path'

export const KEYCHAIN_SERVICE = 'oneterm-claude-account'   // bin/claude-account.sh reads the same name
export const accountsFile = (env = process.env) =>
  env.ONETERM_ACCOUNTS_FILE || join(env.HOME || '', '.oneterm', 'accounts.json')

const ID = /^a[a-z0-9]{4,16}$/
export const validAccount = id => typeof id === 'string' && ID.test(id)
export const cleanAccountName = s =>
  String(s ?? '').replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 24).trim()

/** [{ id, name }]. A missing file is empty. A broken one is empty too, unless
 * `strict`: whoever is about to WRITE must not mistake it for "no accounts". */
export function readAccounts(file, { strict = false } = {}) {
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8'))
    if (!Array.isArray(raw)) throw new Error('not a list')
    return raw.filter(a => validAccount(a?.id) && cleanAccountName(a.name))
      .map(a => ({ id: a.id, name: cleanAccountName(a.name) }))
  } catch (e) {
    if (strict && e.code !== 'ENOENT') throw e
    return []
  }
}

export function writeAccounts(file, list) {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file + '.tmp', JSON.stringify(list, null, 2) + '\n')
  renameSync(file + '.tmp', file)
}

/** The list with `name` in it. A name already there keeps its id, which is how
 * signing in again replaces an expired or wrong token. */
export function withAccount(list, name, newId) {
  const same = list.find(a => a.name.toLowerCase() === name.toLowerCase())
  const id = same?.id ?? newId
  return { id, list: same ? list.map(a => a.id === id ? { id, name } : a) : [...list, { id, name }] }
}

const TOKEN = /^sk-ant-oat\d\d-[A-Za-z0-9_-]{60,}$/
export const validToken = t => TOKEN.test(t)

/** The token `claude setup-token` printed, off the rendered screen. It is
 * longer than a narrow pane, so its tail can sit on the lines below: lines
 * made of token characters and nothing else. Too short is no token at all. */
export function extractToken(screen) {
  const lines = String(screen).split('\n').map(l => l.trim())
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = lines[i].match(/sk-ant-oat\d\d-[A-Za-z0-9_-]*/)
    if (!m) continue
    let token = m[0]
    if (lines[i].endsWith(token))
      for (let j = i + 1; j < lines.length && /^[A-Za-z0-9_-]+$/.test(lines[j]); j++) token += lines[j]
    if (validToken(token)) return token
  }
  return null
}
