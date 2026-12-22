/* The tab snapshot: the last known set of tabs, on disk, so a crash, reboot
 * or tmux death does not wipe the rail with nothing to rebuild it from.
 *
 * Pure so test/tabsnap.test.mjs runs the code that ships; the file I/O is in
 * snapstore.mjs. The snapshot is not just "what tmux shows right now": an
 * entry whose tab vanished WITHOUT being closed through oneterm (a reboot
 * kills every tmux session) stays in the file as MISSING, so it can be
 * restored later even if new tabs were opened in between. Only an explicit
 * kill removes an entry.
 *
 * Entry fields mirror what createSession needs to bring a tab back, plus the
 * Claude conversation so the restore resumes the exact chat:
 *   key     stable id of this entry inside the snapshot (Now refers to keys)
 *   id      last tmux session id known for it (null when never restored)
 *   label, cwd, cmd, skip, provider, account, folder, group
 *   conv    conversation id running in the tab (claude/deepseek), or null
 */
import { validFolder } from './folders.mjs'
import { validGroup } from './groups.mjs'
import { CONV_ID } from './branch.mjs'

export const MAX_TABS = 200
export const CLOSED_MAX = 30
const KEY_RE = /^k[0-9a-z]{1,16}$/
const TAB_ID_RE = /^s[0-9a-z]{4,16}$/
const str = (v, max) => typeof v === 'string' ? v.slice(0, max) : ''
const nonEmpty = (v, max) => { const s = str(v, max); return s.length ? s : null }

export const emptySnapshot = () => ({ tabs: [], now: [], closed: [] })

/* What a tab entry looks like after walking the file. Anything not ours is
   dropped, never defaulted into a tab that would open somewhere unexpected. */
function cleanEntry(raw){
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const cwd = str(raw.cwd, 1024)
  if (!cwd.startsWith('/')) return null
  const cmd = raw.cmd === 'claude' ? 'claude' : 'shell'
  // the row format is delimiter-separated: a label must not forge fields
  const label = str(raw.label, 60).replace(/[\r\n]+/g, ' ').split('|~|').join('/').trim()
  return {
    key: KEY_RE.test(raw.key) ? raw.key : null,
    id: typeof raw.id === 'string' && TAB_ID_RE.test(raw.id) ? raw.id : null,
    label: label || cwd.split('/').filter(Boolean).pop() || '~',
    cwd,
    cmd,
    skip: cmd === 'claude' && raw.skip === true,
    provider: cmd === 'claude' && raw.provider === 'deepseek' ? 'deepseek' : null,
    account: cmd === 'claude' ? nonEmpty(raw.account, 64) : null,
    folder: validFolder(raw.folder) ? raw.folder : null,
    group: validGroup(raw.group) ? raw.group : null,
    conv: cmd === 'claude' && typeof raw.conv === 'string' && CONV_ID.test(raw.conv) ? raw.conv : null,
  }
}

export function parseSnapshot(text){
  if (text == null || String(text).trim() === '') return { ...emptySnapshot(), corrupt: false }
  let doc
  try { doc = JSON.parse(text) } catch { return { ...emptySnapshot(), corrupt: true } }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc) || !Array.isArray(doc.tabs))
    return { ...emptySnapshot(), corrupt: true }
  const tabs = [], keys = new Set(), tabKeys = new Set(), ids = new Set()
  for (const raw of doc.tabs){
    if (tabs.length >= MAX_TABS) break
    const e = cleanEntry(raw)
    if (!e) continue
    if (!e.key || keys.has(e.key)) e.key = freshKey(keys, keys.size)
    keys.add(e.key); tabKeys.add(e.key)
    if (e.id && ids.has(e.id)) e.id = null          // one live session cannot be two entries
    if (e.id) ids.add(e.id)
    tabs.push(e)
  }
  const closed = []
  if (Array.isArray(doc.closed)){
    for (const raw of doc.closed){
      if (closed.length >= CLOSED_MAX) break
      const e = cleanEntry(raw)
      if (!e || !Number.isFinite(raw.closedAt)) continue
      if (!e.key || keys.has(e.key)) e.key = freshKey(keys, keys.size)
      keys.add(e.key)
      e.closedAt = raw.closedAt
      closed.push(e)
    }
  }
  const now = []
  if (Array.isArray(doc.now)){
    const seen = new Set()
    for (const k of doc.now){
      if (typeof k !== 'string' || seen.has(k) || !tabKeys.has(k)) continue
      seen.add(k); now.push(k)
      if (now.length >= MAX_TABS) break
    }
  }
  return { tabs, now, closed, corrupt: false }
}

export const serializeSnapshot = snap =>
  JSON.stringify({ v: 1, tabs: snap.tabs, now: snap.now, closed: snap.closed ?? [] }, null, 1) + '\n'

function freshKey(taken, n = 0){
  let i = n
  for (;;){
    const k = 'k' + (i++).toString(36)
    if (!taken.has(k)) return k
  }
}

/* Live session -> entry fields. `convId` is what server.mjs resolves from the
   hook/registry; a shell has none whatever the session may have run before. */
function fieldsOf(s){
  const cmd = s.cmd === 'claude' ? 'claude' : 'shell'
  return {
    label: str(s.label, 60) || str(s.cwd, 1024).split('/').filter(Boolean).pop() || '~',
    cwd: str(s.cwd, 1024),
    cmd,
    skip: cmd === 'claude' && s.skip === true,
    provider: cmd === 'claude' && s.provider === 'deepseek' ? 'deepseek' : null,
    account: cmd === 'claude' ? nonEmpty(s.account, 64) : null,
    folder: validFolder(s.folder) ? s.folder : null,
    group: validGroup(s.group) ? s.group : null,
    conv: cmd === 'claude' && typeof s.convId === 'string' && CONV_ID.test(s.convId) ? s.convId : null,
  }
}

/**
 * Fold the live rail into the previous snapshot.
 *
 * - A live session bound to an entry updates that entry in place.
 * - A live session with no entry adopts a MISSING entry with the same
 *   conversation (a tab you resumed by hand), else becomes a new entry.
 * - Entries not matched to a live session stay as missing, unless their id
 *   is in `killed` (closed through oneterm).
 * - Order: live sessions in rail order, then missing entries in their old
 *   order. That is what makes a post-reboot restore land back in order.
 * - Now: live tabs follow `nowIds`; missing entries keep their previous Now
 *   membership so a restore puts them back in Now.
 */
export function updateSnapshot(prev, live, nowIds = [], { killed = new Set(), mint, closedAt = Date.now() } = {}){
  const old = prev && Array.isArray(prev.tabs) ? prev.tabs : []
  const prevNow = prev && Array.isArray(prev.now) ? prev.now : []
  const prevClosed = prev && Array.isArray(prev.closed) ? prev.closed : []
  const entries = old.filter(e => !(e.id && killed.has(e.id))).map(e => ({ ...e }))
  /* Closed tabs are kept with their close time so the rail can show which
     tabs were just closed and reopen them by name (capped, newest first). */
  const closedFromKills = old
    .filter(e => e.id && killed.has(e.id))
    .map(e => ({ ...e, closedAt }))
  const killedConvs = new Set(closedFromKills.map(e => e.conv).filter(Boolean))
  let closed = [...closedFromKills, ...prevClosed.filter(e => !(e.conv && killedConvs.has(e.conv)))]
  const taken = new Set(entries.map(e => e.key).filter(Boolean))
  for (const c of closed) if (c.key) taken.add(c.key)
  const nextKey = () => {
    if (mint){ for (;;){ const k = mint(); if (k && !taken.has(k)){ taken.add(k); return k } } }
    const k = freshKey(taken, taken.size)
    taken.add(k); return k
  }
  const byId = new Map()
  for (const e of entries) if (e.id) byId.set(e.id, e)
  const matched = new Set()          // entry keys bound to live sessions
  const liveEntries = []             // { s, entry }
  const liveIds = new Set()
  // every session that will be live this round — not just the ones seen so
  // far — so adoption never steals an entry whose own live tab comes later
  const allLiveIds = new Set(live
    .filter(s => s && typeof s.id === 'string' && !killed.has(s.id))
    .map(s => s.id))

  for (const s of live){
    if (!s || typeof s.id !== 'string' || killed.has(s.id) || liveIds.has(s.id)) continue
    liveIds.add(s.id)
    let e = byId.get(s.id)
    if (!e){
      // adopt a missing entry holding the same conversation, if one is free
      const conv = fieldsOf(s).conv
      if (conv) e = entries.find(x => !matched.has(x.key) && !allLiveIds.has(x.id) && x.conv === conv)
    }
    if (e){
      const f = fieldsOf(s)
      /* No conversation on the live read does not mean the tab lost one: the
         hook may not have reported since the host restarted. Keep what the
         entry knew until a hook names a conversation (or the tab becomes a
         shell, which clears it like any other claude field). */
      if (f.cmd === 'claude' && f.conv === null && e.conv) f.conv = e.conv
      Object.assign(e, f, { id: s.id })
    } else {
      e = { key: nextKey(), id: s.id, ...fieldsOf(s) }
      entries.push(e)
    }
    byId.set(s.id, e)
    matched.add(e.key)
    liveEntries.push({ s, entry: e })
  }

  const liveOrder = liveEntries.map(x => x.entry)
  const missing = entries.filter(e => !matched.has(e.key))
  /* With no missing entries the live rail order is the truth (drag, branch).
     When some are missing (a partial crash), re-insert each missing entry at
     its old slot relative to the surviving entries instead of dumping them at
     the bottom. */
  let tabs
  if (!missing.length) tabs = liveOrder
  else {
    const oldKeys = new Set(old.map(e => e.key))
    const newEntries = liveOrder.filter(e => !oldKeys.has(e.key))   // opened after the crash: stay on top
    tabs = liveOrder.filter(e => oldKeys.has(e.key))
    const prevPos = new Map(old.map((e, i) => [e.key, i]))
    for (const m of missing){
      const pos = prevPos.get(m.key) ?? -1
      let insertAt = 0
      for (let j = pos - 1; j >= 0; j--){
        const idx = tabs.findIndex(e => e.key === old[j].key)
        if (idx >= 0){ insertAt = idx + 1; break }
      }
      tabs.splice(insertAt, 0, m)
    }
    tabs = [...newEntries, ...tabs]
  }
  const byKey = new Map(tabs.map(e => [e.key, e]))

  const keyById = new Map(liveEntries.map(x => [x.s.id, x.entry.key]))
  const nowLive = []
  const seenNow = new Set()
  for (const id of nowIds || []){
    const k = keyById.get(id)
    if (k && !seenNow.has(k)){ seenNow.add(k); nowLive.push(k) }
  }
  const liveKeys = new Set(liveOrder.map(e => e.key))
  const nowMissing = prevNow.filter(k => byKey.has(k) && !liveKeys.has(k) && !seenNow.has(k))
  let now
  if (!nowMissing.length) now = nowLive
  else {
    now = [...nowLive]
    const prevNowPos = new Map(prevNow.map((k, i) => [k, i]))
    for (const k of nowMissing){
      const pos = prevNowPos.get(k) ?? -1
      let insertAt = 0
      for (let j = pos - 1; j >= 0; j--){
        const idx = now.indexOf(prevNow[j])
        if (idx >= 0){ insertAt = idx + 1; break }
      }
      now.splice(insertAt, 0, k)
    }
  }
  /* A closed tab that is live again (resumed by hand from the conversation
     picker) is no longer "just closed". Oldest closed entries fall off first. */
  const liveConvs = new Set(liveEntries.map(x => x.entry.conv).filter(Boolean))
  closed = closed.filter(e => !(e.conv && liveConvs.has(e.conv))).slice(0, CLOSED_MAX)
  return { tabs, now, closed }
}

/** Snapshot entries with no live tab behind them (restorable). */
export function missingSnapshotTabs(snap, live){
  const liveIds = new Set((live || []).map(s => s.id))
  return (snap?.tabs || []).filter(e => !e.id || !liveIds.has(e.id))
}
