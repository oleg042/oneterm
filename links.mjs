/* The links of one conversation, for the Links side of the Messages drawer:
 * every address you or Claude wrote, once each, newest mention last. Links in
 * tool output are left out — a single search result can hold hundreds.
 *
 * Pure so test/links.test.mjs runs the code that ships; the file reading lives
 * in server.mjs. */
import { askOf } from './messages.mjs'

export const MAX_LINKS = 100
const URL_MAX = 2000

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
    return text ? { at, text } : null
  }
  const text = askOf(record)
  return text ? { at, text } : null
}

/* An address, in two shapes: a markdown link's, which runs to its closing
   bracket, and a bare one, which also ends at a quote, a table bar or the next
   address. A bracket is part of either only when it opened inside it. */
const LINK = new RegExp(
  String.raw`(?<=\]\(<?)https?:\/\/(?:[^\s<>()]|\([^\s<>()]*\))+` + '|' +
  String.raw`https?:\/\/(?:(?![,;]https?:\/\/)[^\s<>()\[\]"'` + '`' + String.raw`|\\—，。、；：！？）】」』“”«»]|(?<=\w)'(?=\w)|\([^\s<>()]*\)|\[[^\s<>\[\]]*\])+`, 'gi')

/* An address someone wrote to show a shape — {id}, /:id, …, <workspace> —
   opens nothing, so it is not a link. Three dots between words are real:
   GitHub compares branches as main...feature. */
const TEMPLATE = /[{}…]|(?<!\w)\.\.\.|\.\.\.(?!\w)|%7B\w*%7D|\/:[a-z](?!:)/i

/* A server on this machine is gone once it stops, and a name without a dot
   ("host", "localhost:PORT") was never an address. */
const LOCAL = /^(?:127\.|0\.0\.0\.0$|\[|[^.]*$)|\.localhost$/

/** The addresses in one text, in order. */
export function linksOf(text){
  const s = String(text || ''), out = []
  for (const m of s.matchAll(LINK)){
    const end = m.index + m[0].length
    // "/workspaces/<ws>/x" is a shape too, but <br> and </url> only end the address.
    if (TEMPLATE.test(m[0]) || (s[end] === '<' && !/^<(?:br\b|\/)/i.test(s.slice(end, end + 4)))) continue
    const url = m[0].replace(/[.,;:!?*_~'"]+$/, '')
    if (url.length > URL_MAX) continue
    try {
      const u = new URL(url)
      if (!LOCAL.test(u.hostname)) out.push(u.href)
    } catch {}
  }
  return out
}

export const newLinkList = () => ({ links: new Map() })     // address -> when it was last written

/** Adds what one record wrote. A link mentioned again moves to the end. */
export function addLinks(list, { at, text }){
  for (const url of linksOf(text)){
    list.links.delete(url)
    list.links.set(url, at)
    if (list.links.size > MAX_LINKS) list.links.delete(list.links.keys().next().value)
  }
}

/** What the drawer shows. */
export const newestLinks = list => [...list.links].map(([url, at]) => ({ url, at }))
