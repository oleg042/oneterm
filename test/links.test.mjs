/* The links side of the Messages drawer.   node test/links.test.mjs */
import { linksOf, writtenBy, newLinkList, addLinks, newestLinks, MAX_LINKS } from '../links.mjs'

let pass = 0, fail = 0
const eq = (got, want, m) => {
  const same = JSON.stringify(got) === JSON.stringify(want)
  same ? pass++ : fail++
  console.log(`  ${same ? '\x1b[32m✓' : '\x1b[31m✗'}\x1b[0m ${m}` + (same ? '' : `\n      got  ${JSON.stringify(got)}\n      want ${JSON.stringify(want)}`))
}

console.log('\nlinks in a conversation\n')
// ── finding them
eq(linksOf('see https://a.com/x and http://b.org/y?z=1#top'), ['https://a.com/x', 'http://b.org/y?z=1#top'], 'bare links, query and hash kept')
for (const t of ['[one](https://a.com/1), [two](https://a.com/2)', '|[one](https://a.com/1)|[two](https://a.com/2)|', '[one](https://a.com/1),[two](https://a.com/2)',
  '[a](https://a.com/1)/[b](https://a.com/2)', 'https://a.com/1,https://a.com/2', '| https://a.com/1<br>https://a.com/2 |', '["https://a.com/1","https://a.com/2"]',
  "['https://a.com/1','https://a.com/2']", '[https://a.com/1](https://a.com/2)', '[![CI](https://a.com/1)](https://a.com/2)'])
  eq(linksOf(t), ['https://a.com/1', 'https://a.com/2'], `two stay two: ${t}`)

// ── where one ends
for (const [t, want] of [
  ['Open https://a.com/x.', 'https://a.com/x'], ['(https://a.com/x)', 'https://a.com/x'],
  ['**https://a.com/x**', 'https://a.com/x'], ['`https://a.com/x`', 'https://a.com/x'],
  ['<https://a.com/x>', 'https://a.com/x'], ['"https://a.com/x",', 'https://a.com/x'],
  ['|https://a.com/x|', 'https://a.com/x'], ['is it https://a.com/x?', 'https://a.com/x'],
  ['https://en.wikipedia.org/wiki/Foo_(bar)', 'https://en.wikipedia.org/wiki/Foo_(bar)'],
  ['(see https://en.wikipedia.org/wiki/Foo_(bar)).', 'https://en.wikipedia.org/wiki/Foo_(bar)'],
  ['[w](https://en.wikipedia.org/wiki/Foo_(bar))', 'https://en.wikipedia.org/wiki/Foo_(bar)'],
  ['[x](https://a.com/x).', 'https://a.com/x'], ['https://a.com/x/', 'https://a.com/x/'],
  ['[https://a.com/x]', 'https://a.com/x'], ['[x](https://a.com/x "A tip")', 'https://a.com/x'], ['[x](<https://a.com/x>)', 'https://a.com/x'],
  ['[docs](https://a.com/x)...', 'https://a.com/x'], ['[docs](https://a.com/x)…', 'https://a.com/x'], ['[docs](https://a.com/x){target=_blank}', 'https://a.com/x'],
  ['<url>https://a.com/x</url>', 'https://a.com/x'], ['https://a.com/x—see', 'https://a.com/x'], ['https://a.com/x，然后', 'https://a.com/x'],
  ["'https://a.com/x'", 'https://a.com/x'], ["https://en.wikipedia.org/wiki/Moore's_law", "https://en.wikipedia.org/wiki/Moore's_law"],
  ['https://a.com/x[1]', 'https://a.com/x[1]'], ['[x](https://a.com/?q=a|b)', 'https://a.com/?q=a|b'],
  ['https://github.com/o/r/compare/main...feature', 'https://github.com/o/r/compare/main...feature'],
  ['https://x.sharepoint.com/:w:/s/Team/Eabc?e=1', 'https://x.sharepoint.com/:w:/s/Team/Eabc?e=1'],
  ['https://a.com/?f=%7B%22a%22%3A1%7D', 'https://a.com/?f=%7B%22a%22%3A1%7D'],
  ['https://web.archive.org/web/2020/https://a.com/x', 'https://web.archive.org/web/2020/https://a.com/x'],
]) eq(linksOf(t), [want], `ends right: ${t}`)

// ── what is not a link
for (const t of ['https://app.clay.com/workspaces/<ws>/w', 'https://api.x.com/v3/{id}/assets', 'https://api.x.com/items/:id', 'https://api.x.com/%7Bid%7D', 'https://a.com/x...', 'https://…', 'https://linkedin.com/…',
  'https://www.x.com/?id=...&b=1', 'https://${host}/x', 'http://localhost:PORT/', 'https://', 'https://host/path', 'ftp://a.com/x',
  'javascript:alert(1)', '[x](javascript:alert(1))', '[x](/local/path)'])
  eq(linksOf(t), [], `not a link: ${t}`)
for (const t of ['http://localhost:7331/#abc', 'http://127.0.0.1:3000/', 'http://0.0.0.0:80', 'http://[::1]:3000/', 'http://app.localhost:3000'])
  eq(linksOf(t), [], `this machine only: ${t}`)
{
  const many = '[' + Array.from({ length: 20000 }, (_, i) => `{"u":"https://a.com/${i}","t":"[x](https://b.com/${i})"}`).join(',') + ']', t = performance.now()
  eq(linksOf(many).length, 40000, 'a huge pasted line is read whole')
  const nasty = [`](https://a.com `, `https://a.com(`, `https://a.com[`, `[`, `https://a.com/'`].map(x => linksOf(x.repeat(100000)).length)
  eq([nasty.length, performance.now() - t < 2000], [5, true], 'and quickly, however it is shaped')
}

// ── who wrote it
const claude = (text, more = {}) => ({ type: 'assistant', timestamp: '2026-12-22T10:00:00Z', message: { role: 'assistant', content: [{ type: 'text', text }] }, ...more })
const you = (text, more = {}) => ({ type: 'user', origin: { kind: 'human' }, timestamp: '2026-12-22T10:00:00Z', message: { role: 'user', content: text }, ...more })
eq(writtenBy(claude('hi'))?.text, 'hi', "Claude's reply")
eq(writtenBy(you('hi'))?.text, 'hi', 'your prompt')
eq(writtenBy({ type: 'attachment', timestamp: '2026-12-22T10:00:00Z', attachment: { type: 'queued_command', humanTurn: true, prompt: 'look at https://a.com/x' } })?.text,
  'look at https://a.com/x', 'a prompt sent while Claude was working')
eq(writtenBy(you('<command-name>/review</command-name><command-args>https://a.com/x</command-args>'))?.text, '/review https://a.com/x', 'the words after a slash command')
eq(writtenBy({ type: 'assistant', message: { content: [{ type: 'tool_use', input: { url: 'https://a.com' } }, { type: 'thinking', thinking: 'https://b.com' }] } }), null, 'tool calls and thinking are not')
eq(writtenBy({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: 'https://a.com' }] } }), null, 'tool output is not')
eq(writtenBy(you('https://a.com', { origin: { kind: 'task-notification' } })), null, 'a background notice is not')
eq([writtenBy(claude('x', { isSidechain: true })), writtenBy(claude('x', { isApiErrorMessage: true }))], [null, null], "a subagent's reply and an error notice are not")

// ── the list
{
  const list = newLinkList(), add = (text, at) => addLinks(list, { at, text })
  add('[Docs](https://a.com/x) https://b.com', 1); add('look https://a.com/x', 2)
  eq(newestLinks(list), [{ url: 'https://b.com/', at: 1 }, { url: 'https://a.com/x', at: 2 }], 'one row per link, at the time and place of its last mention')
  add('https://b.com/', 4)
  eq(list.links.size, 2, 'with and without the closing slash is one link')
  for (let i = 0; i < 130; i++) add('https://c.com/' + i, 5)
  eq([MAX_LINKS, newestLinks(list).length, newestLinks(list)[0].url, newestLinks(list).at(-1).url], [100, 100, 'https://c.com/30', 'https://c.com/129'], 'the newest 100 are kept')
}

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
