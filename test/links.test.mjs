/* The links side of the Messages drawer.   node test/links.test.mjs */
import { linksOf, writtenBy, newLinkList, addLinks, newestLinks, MAX_LINKS } from '../links.mjs'

let pass = 0, fail = 0
const eq = (got, want, m) => {
  const same = JSON.stringify(got) === JSON.stringify(want)
  same ? pass++ : fail++
  console.log(`  ${same ? '\x1b[32m✓' : '\x1b[31m✗'}\x1b[0m ${m}` + (same ? '' : `\n      got  ${JSON.stringify(got)}\n      want ${JSON.stringify(want)}`))
}
const urls = t => linksOf(t).map(l => l.url)

console.log('\nlinks in a conversation\n')
// ── finding them
eq(urls('see https://a.com/x and http://b.org/y?z=1#top'), ['https://a.com/x', 'http://b.org/y?z=1#top'], 'bare links, query and hash kept')
eq(linksOf('[HubSpot scopes](https://docs.google.com/document/d/1Cz/edit). Each'),
  [{ url: 'https://docs.google.com/document/d/1Cz/edit', title: 'HubSpot scopes', near: '' }], 'a markdown link brings its title')
for (const [t, want] of [['| [1125](https://a.com/1125/) Eixample, 84 m² | €170k |', '1125 Eixample, 84 m²'], ['| [1125](https://a.com/1125/) | Gòtic | €338k |', '1125 Gòtic'],
  ['- [1125](https://a.com/1125): **cash only**, no mortgage', '1125 cash only, no mortgage'], ['[1125](https://a.com/1125), [1126](https://a.com/1126)', '1125'],
  ['[1125](https://a.com/1125) and [1126](https://a.com/1126) are the same flat.', '1125'],
  ['| [Flat](https://a.com/1125/) Eixample |', 'Flat']]) eq(linksOf(t)[0].title, want, `a number brings its words: ${t}`)
eq(linksOf('[**PR `#84`**](https://github.com/o/r/pull/84)')[0].title, 'PR #84', 'bold and code marks leave the title')
eq(linksOf('[https://a.com/x](https://a.com/x)'), [{ url: 'https://a.com/x', title: '', near: '' }], 'an address used as its own title is no title')
eq(linksOf('[a [b] c](https://a.com/x)')[0].title, 'a [b] c', 'brackets inside a title')
eq(urls('[one](https://a.com/1), [two](https://a.com/2)'), ['https://a.com/1', 'https://a.com/2'], 'two on one line stay two')
eq(urls('[x](https://a.com/x "A tip")'), ['https://a.com/x'], 'a markdown tooltip is left out')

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
  ['[https://a.com/x]', 'https://a.com/x'],
]) eq(urls(t), [want], `ends right: ${t}`)

// ── what is not a link
for (const t of ['https://app.clay.com/workspaces/<ws>/w', 'https://api.x.com/v3/{id}/assets', 'https://api.x.com/items/:id', 'https://…', 'https://linkedin.com/…',
  'https://www.x.com/?id=...&b=1', 'https://${host}/x', 'http://localhost:PORT/', 'https://', 'https://host/path', 'ftp://a.com/x',
  'javascript:alert(1)', '[x](javascript:alert(1))', '[x](/local/path)'])
  eq(urls(t), [], `not a link: ${t}`)
eq(urls('http://localhost:7331/#abc http://127.0.0.1:3000/'), ['http://localhost:7331/#abc', 'http://127.0.0.1:3000/'], 'this machine counts')

// ── what a bare one is about
for (const [t, want] of [
  ['It is live. Change 1–3 is open as PR #487: https://github.com/o/r/pull/487. Its checks pass', 'Change 1–3 is open as PR #487'],
  ['- In the app: https://a.com/x', 'In the app'], ['1. **Portal**: `https://a.com/x`', 'Portal'],
  ['| **Demo Request** | `https://a.com/x` |', 'Demo Request'], ['The Decisions page is at https://a.com/x', 'The Decisions page'],
  ['https://a.com/x why is this empty? look', 'why is this empty?'], ['https://a.com/x', ''], ['intro line\nhttps://a.com/x\nnext', ''],
  ['Filler ' + 'word '.repeat(30) + 'the new page: https://a.com/x', '…' + 'word '.repeat(11) + 'the new page'],
]) eq(linksOf(t)[0].near, want, `about: ${JSON.stringify(t.slice(0, 50))}`)
eq(linksOf('Staging https://a.com/1 and prod https://a.com/2').map(l => l.near), ['Staging', 'prod'], 'two on a line get their own words')
eq(linksOf('snake_case_name at https://a.com/x')[0].near, 'snake_case_name', 'underscores inside a word stay')

// ── who wrote it
const claude = (text, more = {}) => ({ type: 'assistant', timestamp: '2026-12-22T10:00:00Z', message: { role: 'assistant', content: [{ type: 'text', text }] }, ...more })
const you = (text, more = {}) => ({ type: 'user', origin: { kind: 'human' }, timestamp: '2026-12-22T10:00:00Z', message: { role: 'user', content: text }, ...more })
eq(writtenBy(claude('hi')).you, false, "Claude's reply")
eq(writtenBy(you('hi')).you, true, 'your prompt')
eq(writtenBy({ type: 'attachment', timestamp: '2026-12-22T10:00:00Z', attachment: { type: 'queued_command', humanTurn: true, prompt: 'look at https://a.com/x' } })?.text,
  'look at https://a.com/x', 'a prompt sent while Claude was working')
eq(writtenBy(you('<command-name>/review</command-name><command-args>https://a.com/x</command-args>'))?.text, '/review https://a.com/x', 'the words after a slash command')
eq(writtenBy({ type: 'assistant', message: { content: [{ type: 'tool_use', input: { url: 'https://a.com' } }, { type: 'thinking', thinking: 'https://b.com' }] } }), null, 'tool calls and thinking are not')
eq(writtenBy({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: 'https://a.com' }] } }), null, 'tool output is not')
eq(writtenBy(you('https://a.com', { origin: { kind: 'task-notification' } })), null, 'a background notice is not')
eq([writtenBy(claude('x', { isSidechain: true })), writtenBy(claude('x', { isApiErrorMessage: true }))], [null, null], "a subagent's reply and an error notice are not")

// ── the list
{
  const list = newLinkList(), add = (text, at, y = false) => addLinks(list, { you: y, at, text })
  add('[Docs](https://a.com/x) https://b.com', 1); add('look https://a.com/x', 2, true); add('https://a.com/x', 3)
  eq(newestLinks(list), [{ url: 'https://b.com/', title: '', at: 1, you: false }, { url: 'https://a.com/x', title: 'Docs', at: 3, you: true }],
    'one row per link: last mention sets time and place, title and "you" are kept')
  add('The plan page is https://d.com/p', 3); add('merge it now https://d.com/p', 3, true); add('why https://e.com/', 3, true)
  eq(newestLinks(list).slice(-2).map(l => l.title), ['The plan page', ''], "Claude's description outlives your order; one word of yours is no title")
  add('[77](https://e.com/) Balaídos flat', 3); add('see [77](https://e.com/).', 3)
  eq(newestLinks(list).at(-1).title, '77 Balaídos flat', 'a bare number does not replace a better title')
  add('https://b.com/', 4)
  eq(list.links.size, 4, 'with and without the closing slash is one link')
  for (let i = 0; i < 130; i++) add('https://c.com/' + i, 5)
  eq([MAX_LINKS, newestLinks(list).length, newestLinks(list)[0].url, newestLinks(list).at(-1).url], [100, 100, 'https://c.com/30', 'https://c.com/129'], 'the newest 100 are kept')
}

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
