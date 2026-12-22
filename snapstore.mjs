/* The tab snapshot file — one small JSON file, held in memory and written
 * through. Same safety as folderstore.mjs: a write is a temp file renamed
 * into place, and a file we could not read as ours is moved aside before the
 * first write, never silently overwritten. Shape and rules: tabsnap.mjs. */
import { readFile, writeFile, rename, mkdir } from 'node:fs/promises'
import { dirname } from 'node:path'
import { parseSnapshot, serializeSnapshot, emptySnapshot } from './tabsnap.mjs'

export function createSnapStore(path, now = Date.now){
  let snap = emptySnapshot(), corrupt = false, keptAside = false
  return {
    async load(){
      let text = null
      try { text = await readFile(path, 'utf8') } catch {}
      const r = parseSnapshot(text)
      snap = { tabs: r.tabs, now: r.now, closed: r.closed }
      corrupt = r.corrupt
      return snap
    },
    get: () => snap,
    /** Raw text as it would be written — used to skip no-op writes. */
    text: () => serializeSnapshot(snap),
    async save(next){
      await mkdir(dirname(path), { recursive: true })
      if (corrupt && !keptAside){
        try { await rename(path, `${path}.bad-${now()}`) } catch (e) { if (e?.code !== 'ENOENT') throw e }
        keptAside = true
      }
      const tmp = path + '.tmp'
      await writeFile(tmp, serializeSnapshot(next))
      await rename(tmp, path)
      snap = next
    },
  }
}
