/* Transcript prompts → the Messages panel and scroll-to matching.
 *   node test/messages.test.mjs
 */
import { userMessageOf, previewOf, anchorOf, matchOf, normalizeForMatch, paneHasAnchor, promptLines, MAX_MESSAGES } from '../messages.mjs'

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
eq(MAX_MESSAGES > 0, true, 'message cap exists')

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
