/* The Now list on disk — one small JSON file, held in memory by the host and
 * written through. Same shape and same safety as folderstore.mjs: a write is a
 * temp file renamed into place, and a file we could not read as ours is moved
 * aside before the first write, never silently overwritten. Rules: now.mjs. */
import { readFile, writeFile, rename, mkdir } from 'node:fs/promises'
import { dirname } from 'node:path'
import { parseNow, serializeNow } from './now.mjs'

export function createNowStore(path, now = Date.now){
  let ids = [], corrupt = false, keptAside = false
  return {
    async load(){
      let text = null
      try { text = await readFile(path, 'utf8') } catch {}
      const r = parseNow(text)
      ids = r.ids; corrupt = r.corrupt
      return ids
    },
    get: () => ids,
    async save(next){
      await mkdir(dirname(path), { recursive: true })
      if (corrupt && !keptAside){
        try { await rename(path, `${path}.bad-${now()}`) } catch (e) { if (e?.code !== 'ENOENT') throw e }
        keptAside = true
      }
      const tmp = path + '.tmp'
      await writeFile(tmp, serializeNow(next))
      await rename(tmp, path)
      ids = next
    },
  }
}
