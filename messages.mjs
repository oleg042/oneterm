/* Reading a Claude Code transcript for the Messages panel: which JSONL records
 * are the user's own prompts, how a row is previewed, and how a prompt is
 * matched against the lines Claude Code shows while scrolled back.
 *
 * Pure so test/messages.test.mjs runs the code that ships; the file reading
 * and the tmux scrolling live in server.mjs. */

export const MAX_MESSAGES = 100
const PREVIEW_MAX = 140
const TEXT_MAX = 8000
const ANCHOR_MAX = 40

/* Normalise for matching against a captured pane: the terminal wraps, styles
   markdown and puts prompt glyphs around the text, so only the letters and
   digits of the message are compared, in order, case-folded. */
export const normalizeForMatch = s =>
  String(s || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '')

/** The prompt text of a transcript record, or null for tools/results/meta. */
export function userMessageOf(record){
  if (!record || record.isMeta === true || record.isSidechain === true) return null
  // A prompt typed while Claude was still working is delivered mid-turn as
  // an attachment record, not a user record — it is still something you asked.
  if (record.type === 'attachment'){
    const a = record.attachment
    if (a?.type !== 'queued_command' || a.humanTurn !== true) return null
    const text = typeof a.prompt === 'string' ? a.prompt
      : Array.isArray(a.prompt) ? a.prompt.map(b => b?.type === 'text' ? b.text : '').join('\n') : ''
    const trimmed = text.trim()
    if (!trimmed) return null
    return { at: Date.parse(record.timestamp || a.timestamp || '') || 0, text: trimmed }
  }
  if (record.type !== 'user') return null
  // Claude Code names who a turn came from. A finished background task or
  // another agent writes a user record too; neither is something you typed.
  if (record.origin?.kind && record.origin.kind !== 'human') return null
  const msg = record.message
  if (!msg || (msg.role && msg.role !== 'user')) return null
  const content = msg.content
  let text = ''
  if (typeof content === 'string') text = content
  else if (Array.isArray(content)){
    // Tool results are recorded as user records with a tool_result block;
    // they are the agent's plumbing, not something the user typed.
    if (content.some(c => c && c.type === 'tool_result')) return null
    text = content
      .filter(c => c && c.type === 'text' && typeof c.text === 'string')
      .map(c => c.text)
      .join('\n')
  }
  text = text.trim()
  if (!text) return null
  // Claude Code's own plumbing lands in the transcript as user records too:
  // slash-command wrappers, compact/local stdout, artifact context, and the
  // interrupt marker from pressing Esc.
  if (/^\[Request interrupted by user/.test(text)) return null
  if (/^This session is being continued from a previous conversation/.test(text)) return null
  if (/^<(?:local-command|command-name|command-message|command-args|system-reminder|task-notification|artifact-content|bash-(?:stdout|stderr|input))\b/i.test(text))
    return null
  const at = Date.parse(record.timestamp || '') || 0
  return { at, text }
}

/** One-line summary for the messages list. */
export function previewOf(text){
  const line = String(text || '').replace(/\s+/g, ' ').trim()
  return line.length > PREVIEW_MAX ? line.slice(0, PREVIEW_MAX - 1).trimEnd() + '…' : line
}

/** The text of a record that is something the user ASKED, or null. Wider than
 *  userMessageOf in two ways, because the rail names the newest ask whatever
 *  way it arrived: a prompt typed while Claude was still working is delivered
 *  mid-turn as an attachment, not a user record, and a skill typed as a slash
 *  command (/deep-code-review …) is wrapped in tags. Built-ins such as /clear
 *  carry no origin and are not asks. */
export function askOf(record){
  if (record?.type === 'attachment'){
    const a = record.attachment
    if (a?.type !== 'queued_command' || a.humanTurn !== true || record.isSidechain === true) return null
    const text = typeof a.prompt === 'string' ? a.prompt
      : Array.isArray(a.prompt) ? a.prompt.map(b => b?.type === 'text' ? b.text : '').join('\n') : ''
    return text.trim() || null
  }
  if (record?.type === 'user' && record.origin?.kind === 'human' && typeof record.message?.content === 'string'){
    const name = /<command-name>\s*(\/[^<]+?)\s*<\/command-name>/.exec(record.message.content)
    if (name && /^\s*<command-/.test(record.message.content)){
      const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(record.message.content)
      return (name[1] + ' ' + (args?.[1] ?? '')).trim()
    }
  }
  return userMessageOf(record)?.text ?? null
}

const PASTED = /<pasted_content\b[^>]*>([\s\S]*?)<\/pasted_content[^>]*>/gi
const IMAGE = /\.(?:png|jpe?g|gif|webp|heic|tiff?|mov|mp4)$/i

/** One line of an ask for a tab, where about thirty characters show. What you
 *  wrote comes first: a pasted block and a dropped screenshot step aside when
 *  there are words of your own, and any other full path is cut to its name. */
export function askLine(text){
  const full = String(text || '')
  const images = []
  const cutPath = path => {
    const name = path.slice(path.lastIndexOf('/') + 1)
    if (!IMAGE.test(name)) return name
    images.push(name); return ' '
  }
  const own = full.replace(PASTED, ' ').replace(/<\/?pasted_content[^>]*>/gi, ' ')
    .replace(/\[Image #?\d+\]/g, ' ')
    .replace(/(^|\s)'((?:~|\/)[^'\n]*\/[^'\/\n]+)'/g, (_, gap, path) => gap + cutPath(path))
    .replace(/(^|\s)((?:~|\/)[^\s'"]*\/[^\s'"\/]+)/g, (_, gap, path) => gap + cutPath(path))
  const line = previewOf(own)
  if (line) return line
  const pasted = previewOf(full.replace(PASTED, ' $1 ').replace(/\[Image #?\d+\]/g, ' '))
  return images.length ? images[0] : pasted || (/\[Image/.test(full) ? 'Image' : '')
}

/** The newest ask in a buffer of whole transcript lines, or null. Reads from
 *  the end and stops at the first hit: the lines in between are assistant and
 *  tool output, often huge, so they are ruled out on their bytes, unparsed. */
export function newestAsk(buf){
  let end = buf.length
  while (end > 0){
    const nl = buf.lastIndexOf(10, end - 1)
    const line = buf.subarray(nl + 1, end)
    end = nl
    const maybe = line.includes('"queued_command"') ||
      (line.includes('"type":"user"') && !line.includes('"tool_result"'))
    if (!maybe) continue
    let record
    try { record = JSON.parse(line.toString('utf8')) } catch { continue }
    const ask = askLine(askOf(record))
    if (ask) return ask
  }
  return null
}

/** What scroll-to matches — the opening of the message, alnum-only, plus whether
 *  the anchor is the WHOLE message (short prompts must match their prompt line
 *  exactly, so "all" cannot stop on "all testd and shipped?").
 *  Claude Code collapses pasted content in its scrollback to the text before
 *  `<pasted_content>`, so only that visible head can be matched. */
export function matchOf(text){
  let t = String(text || '').replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
  const pasted = t.indexOf('<pasted_content')
  if (pasted >= 0){
    const head = normalizeForMatch(t.slice(0, pasted))
    t = head.length >= 4 ? t.slice(0, pasted)
      : t.slice(pasted).replace(/^<pasted_content[^>]*>/i, '')
  }
  const norm = normalizeForMatch(t)
  return { anchor: norm.slice(0, ANCHOR_MAX), exact: norm.length <= ANCHOR_MAX }
}
export const anchorOf = text => matchOf(text).anchor

/** The rendered user-prompt lines in a captured pane: a leading `❯` only
 *  (prose or tool output quoting one is not a prompt), and not the input
 *  composer sitting between the two bottom rules. */
export function promptLines(pane){
  const lines = String(pane || '').split('\n')
  let lastRule = -1
  for (let i = 0; i < lines.length; i++)
    if (/^[─━-]{10,}\s*$/.test(lines[i].trim())) lastRule = i
  const out = []
  for (let i = 0; i < lines.length; i++){
    if (i === lastRule - 1) continue
    if (!/^\s*❯/.test(lines[i])) continue
    out.push({ row: i, line: lines[i] })
  }
  return out
}

/** Does the visible pane show a user-prompt line (❯ …) carrying this anchor? */
export function paneHasAnchor(pane, anchor, exact = false){
  if (!anchor) return false
  return promptLines(pane).some(({ line }) => {
    const norm = normalizeForMatch(line)
    return exact ? norm === anchor : norm.startsWith(anchor)
  })
}

/* The prompts of one conversation, newest MAX_MESSAGES kept. Each carries `n`,
   its place in the whole conversation: a position in the list would point at a
   different prompt as soon as a new one pushed the oldest out. `seen` counts
   every prompt ever added, because a repeat that has left the list is still in
   the scrollback, where a jump could stop on it. */
export const newPromptList = () => ({ messages: [], total: 0, seen: new Map() })
const seenKey = m => (m.exact ? '=' : '~') + m.anchor

export function addPrompt(list, { text, at }){
  const full = String(text || '')
  const m = { n: list.total++, at, preview: previewOf(text),
              text: full.length > TEXT_MAX ? full.slice(0, TEXT_MAX - 1) + '…' : full,
              ...matchOf(text) }
  list.seen.set(seenKey(m), (list.seen.get(seenKey(m)) || 0) + 1)
  list.messages.push(m)
  if (list.messages.length > MAX_MESSAGES) list.messages.shift()
}

/** Prompt number `n`, which repeat of its text it is counting from the newest,
 * and whether that text was only ever sent once. null when it is not listed. */
export function findPrompt(list, n){
  const at = list.messages.findIndex(m => m.n === n)
  if (at < 0) return null
  const msg = list.messages[at], key = seenKey(msg)
  return { msg, rank: list.messages.slice(at).filter(m => seenKey(m) === key).length,
           unique: list.seen.get(key) === 1 }
}
