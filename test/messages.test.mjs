/* Transcript prompts → the Messages panel and scroll-to matching.
 *   node test/messages.test.mjs
 */
import { userMessageOf, previewOf, anchorOf, matchOf, normalizeForMatch, paneHasAnchor, promptLines, askOf, askLine, newestAsk, MAX_MESSAGES, newPromptList, addPrompt, findPrompt } from '../messages.mjs'

let pass = 0, fail = 0
const ok  = m => { console.log(`  \x1b[32m✓\x1b[0m ${m}`); pass++ }
const bad = m => { console.log(`  \x1b[31m✗\x1b[0m ${m}`); fail++ }
const eq = (got, want, m) => JSON.stringify(got) === JSON.stringify(want)
  ? ok(m) : bad(`${m}\n      got  ${JSON.stringify(got)}\n      want ${JSON.stringify(want)}`)

console.log('\noneterm messages\n')

eq(userMessageOf({ type: 'user', message: { role: 'user', content: 'hello' }, timestamp: '2026-12-22T10:00:00Z' }),
  { at: Date.parse('2026-12-22T10:00:00Z'), text: 'hello' }, 'a plain string prompt is a user message')
eq(userMessageOf({ type: 'user', message: { content: [{ type: 'text', text: 'first' }, { type: 'text', text: 'second' }] } }),
  { at: 0, text: 'first\nsecond' }, 'text blocks are joined')
eq(userMessageOf({ type: 'user', message: { content: [{ type: 'tool_result', content: 'ok' }] } }), null,
  'a tool result is not a user prompt')
eq(userMessageOf({ type: 'user', message: { content: [{ type: 'tool_result' }, { type: 'text', text: 'x' }] } }), null,
  'a record carrying a tool result is skipped')
eq(userMessageOf({ type: 'assistant', message: { role: 'assistant', content: 'hi' } }), null, 'assistant output is skipped')
eq(userMessageOf({ type: 'user', isMeta: true, message: { content: 'x' } }), null, 'meta records are skipped')
eq(userMessageOf({ type: 'user', isSidechain: true, message: { content: 'x' } }), null, 'sidechain records are skipped')
eq(userMessageOf({ type: 'user', message: { content: '   ' } }), null, 'an empty prompt is skipped')
eq(userMessageOf({ type: 'user', message: { content: '<command-name>/compact</command-name>' } }), null,
  'slash-command wrappers are skipped')
eq(userMessageOf({ type: 'user', message: { content: '<local-command-stdout>Compacted</local-command-stdout>' } }), null,
  'local command output is skipped')
eq(userMessageOf({ type: 'user', message: { content: '[Request interrupted by user]' } }), null,
  'the interrupt marker is skipped')
eq(userMessageOf({ type: 'user', message: { content: 'This session is being continued from a previous conversation that ran out of context.' } }),
  null, 'a compaction summary is not a user prompt')
eq(userMessageOf({ type: 'user', role: 'user', message: { content: 'ok' } }).text, 'ok', 'a record without timestamp still works')

eq(userMessageOf({ type: 'user', origin: { kind: 'task-notification' }, message: { content: '<task-notification>done</task-notification>' } }), null,
  'a finished background task is not a user prompt')
eq(userMessageOf({ type: 'user', message: { content: '<task-notification>done</task-notification>' } }), null,
  'nor is one from a Claude Code that does not name the origin')
eq(userMessageOf({ type: 'user', origin: { kind: 'human' }, message: { content: 'typed' } }).text, 'typed', 'a human origin is a prompt')

const human = content => ({ type: 'user', origin: { kind: 'human' }, message: { content } })
const queued = (prompt, more = {}) => ({ type: 'attachment', attachment: { type: 'queued_command', commandMode: 'prompt', humanTurn: true, prompt, ...more } })
eq(userMessageOf(queued('typed while busy')).text, 'typed while busy',
  'a prompt queued while Claude worked is listed in the drawer')
eq(userMessageOf(queued([{ type: 'text', text: 'with a picture' }, { type: 'image' }])).text, 'with a picture',
  'a queued prompt with an image keeps its text')
eq(userMessageOf(queued('<agent-message>hi</agent-message>', { humanTurn: undefined })), null,
  'a queued attachment without humanTurn is skipped')
eq(userMessageOf({ type: 'attachment', attachment: { type: 'file' } }), null,
  'other attachments are not prompts')
eq(askOf(human('do it')), 'do it', 'ask: a typed prompt')
eq(askOf(queued('and also this')), 'and also this', 'ask: a prompt typed while Claude was working')
eq(askOf(queued([{ type: 'text', text: 'with a picture' }, { type: 'image' }])), 'with a picture', 'ask: a queued prompt with an image')
eq(askOf(queued('<agent-message>hi</agent-message>', { humanTurn: undefined, isMeta: true })), null, 'ask: another agent is not you')
eq(askOf({ type: 'attachment', attachment: { type: 'file' } }), null, 'ask: other attachments are not asks')
eq(askOf(human('<command-message>review</command-message>\n<command-name>/review</command-name>\n<command-args>the diff</command-args>')),
  '/review the diff', 'ask: a skill reads as it was typed')
eq(askOf({ type: 'user', message: { content: '<command-name>/clear</command-name>\n<command-args></command-args>' } }), null,
  'ask: a built-in command is not an ask')

eq(askLine("'/Users/me/.oneterm/drops/2026-12-22/Screenshot 2026-12-22 at 13.25.48.png' overhaul the tabs"), 'overhaul the tabs',
  'line: a dropped screenshot steps aside for your words')
eq(askLine("'/Users/me/drops/Screenshot 1.png'"), 'Screenshot 1.png', 'line: a screenshot alone is named')
eq(askLine('look at /Users/me/app/server.mjs and ~/x/y.md'), 'look at server.mjs and y.md', 'line: full paths are cut to the name')
eq(askLine('open https://a.io/b/c and/or /review'), 'open https://a.io/b/c and/or /review', 'line: links and slashes are left alone')
eq(askLine('<pasted_content id="a1">\nlong log\n</pasted_content id="a1">\nwhy does this fail'), 'why does this fail',
  'line: your words, not the paste')
eq(askLine('<pasted_content id="a1">\nlong log\n</pasted_content>'), 'long log', 'line: a paste alone shows what was pasted')
eq(askLine('<pasted_content id="a1">\ncut short'), 'cut short', 'line: an unclosed paste still shows no tag')
eq(askLine('[Image #1] make it blue'), 'make it blue', 'line: an image marker steps aside')
eq(askLine('[Image #1]'), 'Image', 'line: an image alone says so')
eq(askLine(null), '', 'line: nothing is nothing')

const lines = (...rs) => Buffer.from(rs.map(r => typeof r === 'string' ? r : JSON.stringify(r)).join('\n'))
const tool = { type: 'user', message: { content: [{ type: 'tool_result', content: 'x' }] } }
eq(newestAsk(lines(human('first'), tool, human('second'), tool, { type: 'assistant' })), 'second', 'newest: the last ask, past tool output')
eq(newestAsk(lines(human('first'), queued('later'), tool)), 'later', 'newest: a mid-turn prompt counts')
eq(newestAsk(lines('{"type":"user" cut', human('whole'), '{"type":"user"')), 'whole', 'newest: broken lines are stepped over')
eq(newestAsk(lines(human('only'))), 'only', 'newest: a single line')
eq(newestAsk(lines(tool)), null, 'newest: none is null')
eq(newestAsk(Buffer.alloc(0)), null, 'newest: an empty buffer is null')

eq(previewOf('  hello   world \n second line'), 'hello world second line', 'preview is one line, whitespace collapsed')
eq(previewOf('x'.repeat(200)).length, 140, 'preview is capped')
eq(previewOf('x'.repeat(200)).endsWith('…'), true, 'and says so with an ellipsis')

eq(anchorOf('**Move** the path — to the LEFT!'), normalizeForMatch('**Move** the path — to the LEFT!').slice(0, 40),
  'anchor is the alnum-only opening')
eq(anchorOf('x'.repeat(100)).length, 40, 'anchor is capped')
eq(normalizeForMatch('**Hello**, world!'), 'helloworld', 'matching ignores markdown and spaces')
eq(paneHasAnchor('❯ **Hello**, world!', anchorOf('**Hello**, world!'), false), true,
  'a styled prompt line still matches the message')
eq(paneHasAnchor('❯ something else entirely', anchorOf('hello world'), false), false, 'a different line does not match')
eq(paneHasAnchor('anything', ''), false, 'an empty anchor never matches')
eq(paneHasAnchor('assistant said stop here', 'stop', true), false,
  'a short message does not match the same word in ordinary output')
eq(paneHasAnchor('❯ all testd and shipped?\n❯ all', 'all', true), true,
  'a short prompt matches only its own prompt line')
eq(paneHasAnchor('❯ all testd and shipped?\n❯ all', 'all', true), true, 'exact short prompt still matches itself')
eq(paneHasAnchor('❯ all testd and shipped?', 'all', true), false,
  'a short prompt does not match a longer prompt that starts with it')
eq(paneHasAnchor('❯ all testd and shipped?', 'alltestdandshipped', false), true,
  'a long prompt matches its truncated prompt line by prefix')
eq(matchOf('stop'), { anchor: 'stop', exact: true }, 'short messages are exact matches')
eq(matchOf('a much longer message that goes past the anchor limit of forty alnum chars').exact, false,
  'long messages match by prefix')

// ── prompt-line detection: leading glyph only, composer excluded ──
{
  const pane = [
    '❯ how many hours',
    '  assistant prose quoting ❯ push mid-line',
    '❯ push',
    '──────────────────────────────────────',
    '❯ push',
    '──────────────────────────────────────',
    '  status line',
  ].join('\n')
  const lines = promptLines(pane)
  eq(lines.map(x => x.row), [0, 2], 'only leading-❯ lines, and not the composer between the rules')
  eq(paneHasAnchor(pane, 'push', true), true, 'the real prompt line matches')
  const composerOnly = [
    '❯ real prompt',
    '──────────────────────────────────────',
    '❯ push',
    '──────────────────────────────────────',
    '  status line',
  ].join('\n')
  eq(paneHasAnchor(composerOnly, 'push', true), false, 'typed composer text is not a prompt')
  const proseOnly = 'assistant wrote ❯ push here'
  eq(paneHasAnchor(proseOnly, 'push', true), false, 'mid-line ❯ in output is not a prompt')
}
eq(anchorOf('Lets build this <pasted_content id="463e"> 1. Known buying roles'), 'letsbuildthis',
  'pasted content is left out of the anchor: Claude Code hides it in scrollback')
eq(anchorOf('<pasted_content id="1">only pasted body'), 'onlypastedbody', 'a paste-only prompt still has an anchor')
eq(anchorOf('\x1b[2mCompacted\x1b[22m hello'), 'compactedhello', 'ANSI escapes are stripped from the anchor')

/* the list keeps the newest 100 */
{
  const list = newPromptList(), add = text => addPrompt(list, { text, at: 1 })
  add('push'); add('only once, long ago')
  for (let i = 2; i < 100; i++) add('prompt number ' + i)
  eq([list.messages.length, list.total], [100, 100], 'a list of exactly 100 keeps them all')
  eq(findPrompt(list, 0)?.unique, true, 'a prompt sent once is unique')
  add('push')
  eq([MAX_MESSAGES, list.messages.length, list.total], [100, 100, 101], 'the 101st prompt pushes the oldest out')
  eq(findPrompt(list, 0), null, 'the one that left is not found, rather than its neighbour')
  eq(findPrompt(list, 50)?.msg.preview, 'prompt number 50', 'a number still means the same prompt after the list moved')
  const again = findPrompt(list, 100)
  eq([again.rank, again.unique], [1, false], 'a repeat whose older copy left the list still counts as repeated')
  add('push')
  eq([findPrompt(list, 100).rank, findPrompt(list, 101).rank], [2, 1], 'repeats are ranked from the newest')
  eq([findPrompt(list, NaN), findPrompt(list, -1), findPrompt(list, 999)], [null, null, null], 'no such number, no prompt')
}

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
