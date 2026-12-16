/* Now — the tabs you are working on right now. Kept pure so test/now.test.mjs
 * runs the code that ships; like folders.mjs it runs IN THE PAGE (served at
 * /now.mjs) and in the host.
 *
 * Now is NOT a folder. A folder owns its tabs (a tab is in at most one); Now
 * is a short list of tab ids that sits ACROSS folders, in an order of its own.
 * Putting a tab in Now never moves it, never changes its folder or its group,
 * and dropping it from Now never closes it: it is still in its folder, as it
 * always was. Because Now has its own order, reordering inside it can never
 * split a group or move a tab of another folder in the host's global order.
 *
 * The list lives in ~/.oneterm/now.json (nowstore.mjs), not in a tmux option:
 * it is one ordered list, and a tmux option per tab would need a second
 * ordering scheme. An id whose tab has gone is simply not shown, and is pruned
 * on the next write. */

/* What the host mints: 's' + base36 time. Matched exactly, nothing looser. */
export const TAB_ID = /^s[0-9a-z]{4,16}$/
export const MAX_NOW = 200

export const validTab = id => typeof id === 'string' && TAB_ID.test(id)

/** The file's text as a list. Never throws. Text that is not ours is an empty list, flagged `corrupt`. */
export function parseNow(text){
  if (text == null || String(text).trim() === '') return { ids: [], corrupt: false }
  let doc
  try { doc = JSON.parse(text) } catch { return { ids: [], corrupt: true } }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc) || !Array.isArray(doc.ids))
    return { ids: [], corrupt: true }
  const seen = new Set(), ids = []
  for (const id of doc.ids){
    if (ids.length >= MAX_NOW) break
    if (!validTab(id) || seen.has(id)) continue
    seen.add(id); ids.push(id)
  }
  return { ids, corrupt: false }
}

export const serializeNow = ids => JSON.stringify({ v: 1, ids: [...ids] }, null, 2) + '\n'

/**
 * Adds tabs to Now, at the TOP (where a new tab lands everywhere else), in
 * the order given — or straight after `after` when that tab is in Now (a
 * branch lands under its parent). A tab already in Now keeps its place.
 * `live` (a Set of the tab ids that exist), when given, prunes the gone ones
 * in the same step. null when nothing would change.
 */
export function addNow(now, ids, live = null, after = null){
  const base = live ? now.filter(id => live.has(id)) : now.slice()
  const have = new Set(base)
  const fresh = []
  for (const id of ids) if (validTab(id) && !have.has(id) && (!live || live.has(id))){ have.add(id); fresh.push(id) }
  const at = after === null ? -1 : base.indexOf(after)
  const next = (at < 0 ? [...fresh, ...base] : [...base.slice(0, at + 1), ...fresh, ...base.slice(at + 1)]).slice(0, MAX_NOW)
  return same(next, now) ? null : next
}

/** Drops tabs from Now (the tabs themselves are untouched). null when nothing would change. */
export function dropNow(now, ids, live = null){
  const gone = new Set(ids)
  const next = now.filter(id => !gone.has(id) && (!live || live.has(id)))
  return same(next, now) ? null : next
}

/**
 * Now's own order after a drag inside it. `visibleIds` is the Now tabs you
 * could see, in their new order; ids in Now whose tab is gone keep no place
 * and are pruned. null unless every id is in Now exactly once, or when the
 * order did not change.
 */
export function orderNow(now, visibleIds, live = null){
  const inNow = new Set(now)
  if (new Set(visibleIds).size !== visibleIds.length || !visibleIds.every(id => inNow.has(id))) return null
  const shown = new Set(visibleIds)
  // ids in Now that were not shown (a tab another window just added) stay, after the shown ones
  const rest = now.filter(id => !shown.has(id) && (!live || live.has(id)))
  const next = [...visibleIds.filter(id => !live || live.has(id)), ...rest]
  return same(next, now) ? null : next
}

/** The Now tabs, in Now's order, skipping ids whose tab is gone. */
export function nowTabs(sessions, now){
  const by = new Map(sessions.map(s => [s.id, s]))
  return now.map(id => by.get(id)).filter(Boolean)
}

/** Is this tab in Now? */
export const inNow = (now, id) => now.includes(id)

/**
 * The tab to land on when the open tab is gone while you are looking at Now:
 * the next Now tab after it (else the one before). null when Now has no other.
 */
export function nowFallback(sessions, now, goneId){
  const tabs = nowTabs(sessions, now).map(s => s.id)
  const at = now.indexOf(goneId)
  const rest = tabs.filter(id => id !== goneId)
  if (!rest.length) return null
  if (at < 0) return rest[0]
  const after = now.slice(at + 1).find(id => rest.includes(id))
  return after ?? rest[rest.length - 1]
}

const LOUDEST = ['wait', 'busy', 'done']      // needs you > working > finished — the folder chips' own rule

/** The Now chip's dot: the Now tabs' states counted, the loudest as `top` (same shape as folders' rollup). */
export function nowRollup(sessions, now, stateOf){
  const c = { wait: 0, busy: 0, done: 0, total: 0, top: '' }
  for (const s of nowTabs(sessions, now)){
    c.total++
    const st = stateOf(s)
    if (LOUDEST.includes(st)) c[st]++
  }
  c.top = LOUDEST.find(k => c[k] > 0) ?? ''
  return c
}

const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i])
