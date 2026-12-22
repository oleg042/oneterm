/* The links of one conversation, for the Links side of the Messages drawer:
 * every address you or Claude wrote, once each, newest mention last. Links in
 * tool output are left out — a single search result can hold hundreds.
 *
 * Pure so test/links.test.mjs runs the code that ships; the file reading lives
 * in server.mjs. */
import { askOf } from './messages.mjs'

export const MAX_LINKS = 100
const URL_MAX = 2000, TITLE_MAX = 120, NEAR_MAX = 70

/** The text of a record that you or Claude WROTE, or null: your prompts, and
 *  Claude's replies without its tool calls, tool results or thinking. */
export function writtenBy(record){
  if (!record || record.isMeta === true || record.isSidechain === true) return null
  const at = Date.parse(record.timestamp || record.attachment?.timestamp || '') || 0
  if (record.type === 'assistant'){
    // Claude Code writes its own error notices as assistant records.
    if (record.isApiErrorMessage === true || record.message?.model === '<synthetic>') return null
    const content = record.message?.content
    const text = Array.isArray(content)
      ? content.filter(b => b?.type === 'text' && typeof b.text === 'string').map(b => b.text).join('\n') : ''
    return text ? { you: false, at, text } : null
  }
  const text = askOf(record)
  return text ? { you: true, at, text } : null
}

/* [title](address), or a bare address. Whitespace, quotes, backticks, angle
   brackets and table bars end a bare one. */
const LINK = /\[((?:[^\[\]\n]|\[[^\[\]\n]*\])*)\]\(\s*<?(https?:\/\/[^\s<>]+)|https?:\/\/[^\s<>"'`|\\]+/gi

/* An address someone wrote to show a shape — {id}, /:id, …, <workspace> —
   opens nothing, so it is not a link. */
const TEMPLATE = /[{}…]|\.\.\.|%7B|\/:[a-z]/i

/* Where the address stops: a closing bracket belongs to it only if it opened
   inside it, and sentence punctuation or bold marks after it never do. */
function trimEnd(url){
  let depth = 0
  for (let i = 0; i < url.length; i++){
    if (url[i] === '(') depth++
    else if (url[i] === ')' && --depth < 0){ url = url.slice(0, i); break }
  }
  while (/[.,;:!?*_~\])}'"]$/.test(url) && !(url.endsWith(')') && depth <= 0 && url.includes('('))) url = url.slice(0, -1)
  return url
}

const plain = t => t.replace(/[`*]+|(^|\s)_+|_+(?=\s|$)/g, '$1').replace(/\s+/g, ' ').trim()
const wordy = t => /[\p{L}\p{N}]{2}/u.test(t)
const onlyNumber = t => t !== '' && !/\p{L}/u.test(t)

/* The words that come after a link: to the end of the sentence or table cell. */
function following(after){
  const t = plain(after.replace(/^[\s|)\]>"'`*.,;:–—-]+/, '').split(/\||(?<=[.!?])\s/)[0]).replace(/(^|[\s,]+)(and|or|&)$/i, '')
  return !wordy(t) ? '' : t.length > NEAR_MAX ? t.slice(0, NEAR_MAX).replace(/\s+\S*$/, '') + '…' : t
}

/* What a bare address is about: the words that lead up to it on its line, or
   the ones after it when it comes first. Without this, four claude.ai
   addresses in a row look like the same link. */
function nearby(before, after){
  let t = plain(before.replace(/[\s|([<"'`*]+$/, '').split('|').pop())
    .replace(/^(?:[-*•>#]+|\d+[.)]|[,;:.)\]]+|and|or)\s+/i, '').replace(/[\s:=–—→-]+$/, '')
    .replace(/(?:[\s,]+(?:is|are|at|and|or|the|a|an|to|in|on|of|see|here))+$/i, '')
  t = t.split(/(?<=[.!?])\s+/).pop()                      // only the sentence it is in
  if (wordy(t)){
    if (t.length <= NEAR_MAX) return t
    return '…' + t.slice(-NEAR_MAX).replace(/^\S*\s+/, '')  // the words nearest the address
  }
  return following(after)
}

/** The links in one text, in order: [{ url, title, near }]. title is what a
 *  markdown link was given; near is the wording around a bare address. */
export function linksOf(text){
  const s = String(text || ''), out = []
  if (!/https?:\/\//i.test(s)) return out
  const all = [...s.matchAll(LINK)]
  for (const [i, m] of all.entries()){
    const raw = m[2] ?? m[0], end = m.index + m[0].length
    if (s[end] === '<' || TEMPLATE.test(raw)) continue
    const url = trimEnd(raw)
    if (url.length > URL_MAX) continue
    let href
    try {
      const u = new URL(url)
      // A host with no dot is only real on this machine.
      if (!/^https?:$/.test(u.protocol) || !(u.hostname.includes('.') || u.hostname === 'localhost' || u.hostname[0] === '[')) continue
      href = u.href
    } catch { continue }
    const given = plain(m[1] ?? '')
    let title = /^https?:\/\//i.test(given) ? '' : given.slice(0, TITLE_MAX), near = ''
    if (!title || onlyNumber(title)){
      // Its own line, and no further than the links either side of it.
      const from = Math.max(s.lastIndexOf('\n', m.index - 1) + 1, i ? all[i - 1].index + all[i - 1][0].length : 0)
      const nl = s.indexOf('\n', end), to = Math.min(nl < 0 ? s.length : nl, all[i + 1]?.index ?? s.length)
      const after = s.slice(m[2] ? end + 1 : m.index + url.length, Math.min(to, end + 400))
      // "[113308618](…) Sant Andreu, 84 m²": the number alone says nothing.
      if (title) title = (title + ' ' + following(after)).trim()
      else near = nearby(s.slice(Math.max(from, m.index - 400), m.index), after)
    }
    out.push({ url: href, title, near })
  }
  return out
}

export const newLinkList = () => ({ links: new Map() })     // address -> { url, title, near, at, you }

/** Adds what one record wrote. A link mentioned again moves to the end with
 *  the time of that mention; it keeps the last title it was given, and stays
 *  marked as yours once you have sent it. */
export function addLinks(list, { you, at, text }){
  for (const { url, title, near: words } of linksOf(text)){
    const had = list.links.get(url)
    // Your words before a link are mostly an order ("merge …"), so Claude's
    // description of it is kept over them, and one word of yours says nothing.
    const near = you ? had?.near || (words.includes(' ') ? words : '') : words || had?.near || ''
    list.links.delete(url)
    list.links.set(url, { url, title: !title || (had?.title && onlyNumber(title)) ? had?.title || '' : title, near, at, you: you || had?.you === true })
    if (list.links.size > MAX_LINKS) list.links.delete(list.links.keys().next().value)
  }
}

/** What the drawer shows: a given title wins over the wording around it. */
export const newestLinks = list => [...list.links.values()]
  .map(({ url, title, near, at, you }) => ({ url, title: title || near, at, you }))
