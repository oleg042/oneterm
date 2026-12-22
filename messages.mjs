/* Reading a Claude Code transcript for the Messages panel: which JSONL records
 * are the user's own prompts, how a row is previewed, and how a prompt is
 * matched against the lines Claude Code shows while scrolled back.
 *
 * Pure so test/messages.test.mjs runs the code that ships; the file reading
 * and the tmux scrolling live in server.mjs. */

export const MAX_MESSAGES = 500
const PREVIEW_MAX = 140
const ANCHOR_MAX = 40

/* Normalise for matching against a captured pane: the terminal wraps, styles
   markdown and puts prompt glyphs around the text, so only the letters and
   digits of the message are compared, in order, case-folded. */
export const normalizeForMatch = s =>
  String(s || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '')

/** The prompt text of a transcript record, or null for tools/results/meta. */
export function userMessageOf(record){
  if (!record || record.type !== 'user' || record.isMeta === true || record.isSidechain === true) return null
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
  if (/^<(?:local-command|command-name|command-message|command-args|system-reminder|artifact-content|bash-(?:stdout|stderr|input))\b/i.test(text))
    return null
  const at = Date.parse(record.timestamp || '') || 0
  return { at, text }
}

/** One-line summary for the messages list. */
export function previewOf(text){
  const line = String(text || '').replace(/\s+/g, ' ').trim()
  return line.length > PREVIEW_MAX ? line.slice(0, PREVIEW_MAX - 1).trimEnd() + '…' : line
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
