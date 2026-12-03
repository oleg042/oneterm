/* The folder list on disk — one small JSON file, kept in memory by whoever
 * holds the store. Not a tmux option: a tmux server option dies with the
 * server, and this host never starts one, so closing the last tab (or a
 * reboot) would have wiped every folder. A folder is something you made; it
 * should outlive its tabs. The parsing and the rules are in folders.mjs;
 * this file only reads and writes. */
import { readFile, writeFile, rename, mkdir } from 'node:fs/promises'
import { dirname } from 'node:path'
import { parseRegistry, serializeRegistry } from './folders.mjs'

/**
 * `load()` reads once and never throws: a missing, empty or unreadable file is
 * an empty list. `save(folders)` writes a temp file and renames it into place,
 * so a crash leaves the old file or the new one, never half of one. If the file
 * could not be read as ours, the first save moves it aside to `<path>.bad-<time>`
 * first, so the next write cannot silently erase folders that were only
 * unreadable. A failed save throws and leaves what `get()` returns unchanged.
 */
export function createFolderStore(path, now = Date.now){
  let folders = [], corrupt = false, keptAside = false
  return {
    async load(){
      let text = null
      try { text = await readFile(path, 'utf8') } catch {}
      const r = parseRegistry(text)
      folders = r.folders; corrupt = r.corrupt
      return folders
    },
    get: () => folders,
    async save(next){
      await mkdir(dirname(path), { recursive: true })
      if (corrupt && !keptAside){
        // Gone already (someone removed it by hand since the load) is as good as set aside
        try { await rename(path, `${path}.bad-${now()}`) } catch (e) { if (e?.code !== 'ENOENT') throw e }
        keptAside = true
      }
      const tmp = path + '.tmp'
      await writeFile(tmp, serializeRegistry(next))
      await rename(tmp, path)
      folders = next
    },
  }
}
