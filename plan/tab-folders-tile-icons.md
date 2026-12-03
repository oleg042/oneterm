# Tile icons: the draft we did not keep

Written 2026-12-03. The folder strip shipped with the **Hairline** look (no box: a letter
over a short line). Before that, Oleg lived with **Tile, thin 32** for a short while and liked
it, so it is kept here in case we want to swap back. Everything else about the thin strip
(32px folded, 148px open, no header, New row after the last chip, only the yellow dot
pulses) is identical in both looks; only the glyphs differ.

## What Tile looks like

A 20px rounded square (1.5px stroke, radius 5.5) around the icon. Main wears four dots in
it; a folder wears its first letter (11.5px, bold). The New folder row is a dashed tile with
a plus. No extra CSS: the line rules below belong to Hairline only.

## Swap back, the quick way

From the repo root, while `public/index.html` still matches the Hairline commit
(or only has unrelated changes elsewhere in the file):

```sh
patch -p1 --dry-run < plan/tab-folders-tile-icons.patch   # check it applies cleanly
patch -p1 < plan/tab-folders-tile-icons.patch
```

The page is read on every request, so a browser refresh shows it. If the file has drifted
and the patch no longer applies, use the snippets below by hand.

## Swap back, by hand

1. In `public/index.html`, replace the block from `// Hairline:` through the
   `ICON_FOLDER` line (the three consts `HLINE`, `ICON_MAIN`, `ICON_FOLDER`) with:

```js
const TILE = '<rect x="0.75" y="0.75" width="18.5" height="18.5" rx="5.5" stroke="currentColor" stroke-width="1.5"/>'
// Main is the tile with a 2x2 grid of dots ("everything"); a folder is the tile with its first letter.
const ICON_MAIN = '<svg width="20" height="20" viewBox="0 0 20 20" fill="none" aria-hidden="true">' + TILE + '<circle cx="7" cy="7" r="1.6" fill="currentColor"/><circle cx="13" cy="7" r="1.6" fill="currentColor"/><circle cx="7" cy="13" r="1.6" fill="currentColor"/><circle cx="13" cy="13" r="1.6" fill="currentColor"/></svg>'
const ICON_FOLDER = '<svg width="20" height="20" viewBox="0 0 20 20" fill="none" aria-hidden="true">' + TILE + '<text x="10" y="14.1" text-anchor="middle" font-size="11.5" font-weight="700" fill="currentColor" font-family="inherit"></text></svg>'
```

2. Delete the two Hairline CSS rules right after `.chip.on{color:var(--accent)}`:
   `.chip .hl{...}` and `.chip.on .hl{...}`.

3. Replace the `<span class="sni">...</span>` inside `#newFolderBtn` with:

```html
<span class="sni"><svg width="20" height="20" viewBox="0 0 20 20" fill="none" aria-hidden="true"><rect x="0.75" y="0.75" width="18.5" height="18.5" rx="5.5" stroke="currentColor" stroke-width="1.5" pathLength="60" stroke-dasharray="3 3"/><path d="M10 6.5v7M6.5 10h7" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg></span>
```

`chipLetter`, `chipEl` and `setChip` do not change: `setChip` finds the `<text>` node and
writes the letter into it in both looks.
