/* Folders — the decisions, kept pure so test/folders.test.mjs runs the code
 * that ships. Like groups.mjs this module runs IN THE PAGE (served at
 * /folders.mjs) and in the host: which tabs a folder shows, where a filed tab
 * lands and which dot a chip wears are decided here and nowhere else.
 *
 * A folder is a name and an id, kept in ~/.oneterm/folders.json so it outlives
 * its tabs. A tab is in at most one, named by its @oneterm_folder option. Main
 * is not a folder: it is whatever is in none, and every id this module hands
 * back for it is ''. A tab pointing at a folder that no longer exists is in
 * Main, so a folder can never hide a tab by going away. Spec: plan/tab-folders.md. */

import { railItems, validGroup } from './groups.mjs'

/* `f` + 8 to 14 of [0-9a-z]. It reaches a tmux option, so it is matched
   exactly and nothing looser — the same rule as GROUP_ID. */
export const FOLDER_ID = /^f[0-9a-z]{8,14}$/
export const MAX_FOLDERS = 40
export const MAX_NAME = 40

export const validFolder = id => typeof id === 'string' && FOLDER_ID.test(id)

/**
 * What a typed name becomes. A name never reaches a tmux row (it lives in the
 * file), but it is still drawn, so: line breaks and tabs are spaces, other
 * control and direction-override characters are gone, and the row delimiter
 * is turned into a slash as /rename does. '' means nothing usable was left.
 */
export function cleanName(raw){
  if (typeof raw !== 'string') return ''
  return raw
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩]/g, '')
    .split('|~|').join('/')
    .replace(/\s+/g, ' ').trim()
    .slice(0, MAX_NAME).trim()
}

/** A fresh id: `f` + 8 base36 digits of time + 2 of luck, bumped past any live id. */
export function newFolderId(live, now = Date.now(), rand = Math.random){
  const taken = new Set(live)
  const time = Math.floor(now).toString(36).padStart(8, '0').slice(-8)
  const luck = Math.min(1295, Math.floor(rand() * 1296))
  for (let i = 0; i < 1296; i++){
    const id = 'f' + time + ((luck + i) % 1296).toString(36).padStart(2, '0')
    if (!taken.has(id)) return id
  }
  return 'f' + time + Math.floor(rand() * 1e6).toString(36).padStart(4, '0')   // 1296 live ids: not reachable (cap is 40)
}

/**
 * The file's text as a list. Never throws. Nothing there is an empty list;
 * text that is not what we write is an empty list too, flagged `corrupt` so
 * the store can keep it aside before the next write overwrites it. Entries
 * that are not usable are dropped, the rest kept.
 */
export function parseRegistry(text){
  if (text == null || String(text).trim() === '') return { folders: [], corrupt: false }
  let doc
  try { doc = JSON.parse(text) } catch { return { folders: [], corrupt: true } }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc) || !Array.isArray(doc.folders))
    return { folders: [], corrupt: true }
  const seen = new Set(), folders = []
  for (const e of doc.folders){
    if (folders.length >= MAX_FOLDERS) break
    if (!e || typeof e !== 'object' || !validFolder(e.id) || seen.has(e.id)) continue
    const name = cleanName(e.name)
    if (!name) continue
    seen.add(e.id); folders.push({ id: e.id, name })
  }
  return { folders, corrupt: false }
}

export const serializeRegistry = folders =>
  JSON.stringify({ v: 1, folders: folders.map(({ id, name }) => ({ id, name })) }, null, 2) + '\n'

/** Appends a folder. null for a name with nothing in it, or a full list. */
export function addFolder(folders, name, now = Date.now(), rand = Math.random){
  const clean = cleanName(name)
  if (!clean || folders.length >= MAX_FOLDERS) return null
  const id = newFolderId(folders.map(f => f.id), now, rand)
  return { folders: [...folders, { id, name: clean }], id }
}

/** null for an unknown folder or a name with nothing in it. */
export function renameFolder(folders, id, name){
  const clean = cleanName(name)
  if (!clean || !folders.some(f => f.id === id)) return null
  return folders.map(f => f.id === id ? { id, name: clean } : f)
}

/** Idempotent: an unknown id changes nothing. What happens to the folder's tabs is the caller's. */
export const deleteFolder = (folders, id) => folders.filter(f => f.id !== id)

/** `beforeId` null puts it last. null for an unknown folder or an unknown `beforeId`. */
export function moveFolder(folders, id, beforeId){
  const me = folders.find(f => f.id === id)
  if (!me || (beforeId !== null && !folders.some(f => f.id === beforeId))) return null
  if (beforeId === id) return folders.slice()
  const rest = folders.filter(f => f.id !== id)
  const at = beforeId === null ? rest.length : rest.findIndex(f => f.id === beforeId)
  return [...rest.slice(0, at), me, ...rest.slice(at)]
}

/* ── what a folder shows ──────────────────────────────────────────────────── */

/** The folder a tab is in: its id if the folder exists, else '' (Main). */
export const folderOf = (s, folders) =>
  validFolder(s?.folder) && folders.some(f => f.id === s.folder) ? s.folder : ''

/** The viewed folder's tabs, in the order they were given. '' is Main. */
export const visibleTabs = (sessions, folders, viewed) =>
  sessions.filter(s => folderOf(s, folders) === viewed)

/**
 * The whole list's order after a folder's own reorder. `visibleIds` is the
 * folder's tabs in their new order; they are put back into the positions the
 * folder's tabs already held, so no other folder's tab ever moves. This is
 * what lets groups.mjs work on one folder's list while the host keeps ONE
 * global order. null unless every id is a tab of `all`, named once.
 */
export function spliceVisibleOrder(all, visibleIds){
  const want = new Set(visibleIds)
  if (want.size !== visibleIds.length || !visibleIds.every(id => all.some(s => s.id === id))) return null
  let k = 0
  return all.map(s => want.has(s.id) ? visibleIds[k++] : s.id)
}

/**
 * Filing tabs into a folder ('' is Main), as the page paints it and the host
 * writes it: the full order, a group for every tab ('' = none) and the
 * destination. null when it cannot or need not happen: a malformed folder id,
 * an unknown or repeated tab, no tabs, or tabs already there. A well-formed id
 * that no longer exists means Main.
 *
 * The tabs land at the TOP of the destination, above its first tab, where a
 * new tab lands today; an empty destination leaves them where they were. They
 * leave their group unless they are exactly one whole group, which moves as a
 * block and keeps its id. A group left with one tab is no group. Because they
 * are put ABOVE the destination's first tab, they are never inside one of its
 * groups, so no drop splits a group.
 */
export function fileTabs(sessions, folders, ids, folder){
  if (typeof folder !== 'string' || (folder !== '' && !validFolder(folder))) return null
  if (!Array.isArray(ids) || !ids.length || new Set(ids).size !== ids.length) return null
  const dest = folder !== '' && folders.some(f => f.id === folder) ? folder : ''
  const named = new Set(ids)
  const moving = sessions.filter(s => named.has(s.id))
  if (moving.length !== ids.length) return null
  if (moving.every(s => folderOf(s, folders) === dest)) return null

  const grp = new Map(sessions.map(s => [s.id, validGroup(s.group) ? s.group : '']))
  const home = folderOf(moving[0], folders)
  const whole = moving.length >= 2 && moving.every(s => folderOf(s, folders) === home)
    && railItems(visibleTabs(sessions, folders, home)).some(it => it.kind === 'group'
        && it.members.length === moving.length && it.members.every(m => named.has(m.id)))
  if (!whole) for (const s of moving) grp.set(s.id, '')

  const rest = sessions.filter(s => !named.has(s.id))
  let at = rest.findIndex(s => folderOf(s, folders) === dest)
  if (at < 0) at = sessions.findIndex(s => named.has(s.id))
  const next = [...rest.slice(0, at), ...moving, ...rest.slice(at)]

  // a group is a run inside ONE folder, so it is counted per folder
  const where = s => named.has(s.id) ? dest : folderOf(s, folders)
  const count = new Map()
  for (const s of next){ const g = grp.get(s.id); if (g){ const k = where(s) + '|' + g; count.set(k, (count.get(k) ?? 0) + 1) } }
  for (const s of next){ const g = grp.get(s.id); if (g && count.get(where(s) + '|' + g) === 1) grp.set(s.id, '') }
  return { ids: next.map(s => s.id), groups: next.map(s => grp.get(s.id)), folder: dest }
}

/**
 * The layout after a folder is deleted: its tabs go back to Main as ONE block,
 * in their own order, above Main's first tab (where filing puts tabs) — so a
 * group that was a run inside the folder is still a run, even though the
 * folder's tabs were spread through the host's single global order. Every tab
 * keeps its group, except a group left with one tab, which is no group. null
 * when there is nothing to rewrite: Main, an unknown folder or an empty one.
 */
export function dissolveFolder(sessions, folders, id){
  if (!validFolder(id)) return null
  const moving = sessions.filter(s => folderOf(s, folders) === id)
  if (!moving.length) return null
  const gone = new Set(moving.map(s => s.id))
  const rest = sessions.filter(s => !gone.has(s.id))
  let at = rest.findIndex(s => folderOf(s, folders) === '')
  if (at < 0) at = sessions.findIndex(s => gone.has(s.id))
  const next = [...rest.slice(0, at), ...moving, ...rest.slice(at)]
  const grp = new Map(sessions.map(s => [s.id, validGroup(s.group) ? s.group : '']))
  const where = s => gone.has(s.id) ? '' : folderOf(s, folders)
  const count = new Map()
  for (const s of next){ const g = grp.get(s.id); if (g){ const k = where(s) + '|' + g; count.set(k, (count.get(k) ?? 0) + 1) } }
  for (const s of next){ const g = grp.get(s.id); if (g && count.get(where(s) + '|' + g) === 1) grp.set(s.id, '') }
  return { ids: next.map(s => s.id), groups: next.map(s => grp.get(s.id)) }
}

/**
 * The groups that break the rule, by id: a group is two or more tabs of ONE
 * folder, in one unbroken run of that folder's list. The host checks this after
 * every /reorder, because a window working from a list a moment old can send an
 * order that splits what another window just filed; a broken group dissolves
 * rather than stay half a group.
 */
export function brokenGroups(sessions, folders){
  const by = new Map()
  for (const s of sessions){
    const g = validGroup(s.group) ? s.group : ''
    if (g){ if (!by.has(g)) by.set(g, []); by.get(g).push(s) }
  }
  const bad = new Set()
  for (const [g, m] of by){
    const f = folderOf(m[0], folders)
    if (m.length < 2 || m.some(s => folderOf(s, folders) !== f)){ bad.add(g); continue }
    const inF = sessions.filter(s => folderOf(s, folders) === f)
    const ix = m.map(s => inF.indexOf(s))
    if (Math.max(...ix) - Math.min(...ix) !== m.length - 1) bad.add(g)
  }
  return bad
}

/**
 * Where to go when the open tab is gone: the first other tab of the viewed
 * folder, else the first other tab anywhere — and the view follows it, so the
 * rail never shows a folder the terminal is not in. null when no tab is left.
 */
export function pickFallback(sessions, folders, viewed, goneId){
  const rest = sessions.filter(s => s.id !== goneId)
  const here = rest.find(s => folderOf(s, folders) === viewed)
  if (here) return { id: here.id, folder: viewed }
  return rest.length ? { id: rest[0].id, folder: folderOf(rest[0], folders) } : null
}

/**
 * The folder a window opens on: the folder of the tab a link names, else the
 * one saved from last time, else the open tab's. null/undefined mean "no such
 * thing"; '' is Main and always exists; a folder that has since gone is skipped.
 */
export function initialView({ link, saved, open }, folders){
  for (const c of [link, saved, open])
    if (c === '' || (typeof c === 'string' && folders.some(f => f.id === c))) return c
  return ''
}

/* ── the dot on a chip ────────────────────────────────────────────────────── */

const LOUDEST = ['wait', 'busy', 'done']      // needs you > working > finished

/**
 * One entry per folder (and '' for Main) with the tabs' states counted and the
 * loudest as `top`. `stateOf` is the page's own, so a chip says exactly what a
 * tab's dot would; idle tabs count in `total` and say nothing.
 */
export function rollup(sessions, folders, stateOf){
  const out = new Map(['', ...folders.map(f => f.id)].map(k => [k, { wait: 0, busy: 0, done: 0, total: 0, top: '' }]))
  for (const s of sessions){
    const c = out.get(folderOf(s, folders)), st = stateOf(s)
    c.total++
    if (LOUDEST.includes(st)) c[st]++
  }
  for (const c of out.values()) c.top = LOUDEST.find(k => c[k] > 0) ?? ''
  return out
}

/** "oneterm · 1 needs you · 2 working · 1 finished": zero counts left out. */
export const dotTitle = (name, c) => [name,
  ...(c.wait ? [`${c.wait} needs you`] : []),
  ...(c.busy ? [`${c.busy} working`] : []),
  ...(c.done ? [`${c.done} finished`] : [])].join(' · ')
