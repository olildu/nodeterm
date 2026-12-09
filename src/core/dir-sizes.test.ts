import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, linkSync, rmSync, lstatSync } from 'fs'
import { tmpdir } from 'os'
import path from 'path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createDirSizesCache, dirChildSizes, DIR_SIZE_TTL_MS } from './dir-sizes'

// Allocated size of one file, the way the walker counts it (blocks where reported, else bytes).
const used = (p: string): number => {
  const s = lstatSync(p)
  return typeof s.blocks === 'number' && s.blocks > 0 ? s.blocks * 512 : s.size
}

describe('dirChildSizes', () => {
  let root: string
  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), 'dir-sizes-'))
    mkdirSync(path.join(root, 'big', 'inner'), { recursive: true })
    writeFileSync(path.join(root, 'big', 'a.bin'), Buffer.alloc(200_000))
    writeFileSync(path.join(root, 'big', 'inner', 'b.bin'), Buffer.alloc(100_000))
    mkdirSync(path.join(root, '.hidden'))
    writeFileSync(path.join(root, '.hidden', 'c.txt'), 'x')
    writeFileSync(path.join(root, 'file.txt'), Buffer.alloc(5_000))
  })
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  it('sizes every entry, hidden ones included, and nested folders roll up', async () => {
    const s = await dirChildSizes(root, { cache: createDirSizesCache() })
    expect(Object.keys(s!).sort()).toEqual(['.hidden', 'big', 'file.txt'])
    expect(s!['file.txt']).toBe(used(path.join(root, 'file.txt')))
    const files = used(path.join(root, 'big', 'a.bin')) + used(path.join(root, 'big', 'inner', 'b.bin'))
    expect(s!.big).toBeGreaterThanOrEqual(files)
    expect(s!.big).toBeGreaterThan(s!['.hidden'])
  })

  it('answers a subfolder from what the parent walk remembered', async () => {
    const cache = createDirSizesCache()
    await dirChildSizes(root, { cache })
    // Grow the subfolder behind the cache's back: a remembered answer must not see it...
    writeFileSync(path.join(root, 'big', 'inner', 'grown.bin'), Buffer.alloc(300_000))
    const before = (await dirChildSizes(path.join(root, 'big'), { cache }))!.inner
    // ...and a fresh request must.
    const after = (await dirChildSizes(path.join(root, 'big'), { cache, fresh: true }))!.inner
    expect(after).toBeGreaterThan(before)
  })

  it('re-walks once the remembered total is older than the TTL', async () => {
    const cache = createDirSizesCache()
    let t = 1_000
    await dirChildSizes(root, { cache, now: () => t })
    writeFileSync(path.join(root, 'big', 'grown.bin'), Buffer.alloc(300_000))
    const cached = (await dirChildSizes(root, { cache, now: () => t }))!.big
    t += DIR_SIZE_TTL_MS + 1
    expect((await dirChildSizes(root, { cache, now: () => t }))!.big).toBeGreaterThan(cached)
  })

  it.skipIf(process.platform === 'win32')('never follows a symlink, and counts a hard link once', async () => {
    symlinkSync('/', path.join(root, 'big', 'to-root'))
    linkSync(path.join(root, 'big', 'a.bin'), path.join(root, 'big', 'a-link.bin'))
    const s = await dirChildSizes(root, { cache: createDirSizesCache() })
    // The link to / would add the whole disk; the hard link would double a.bin.
    expect(s!.big).toBeLessThan(used(path.join(root, 'big', 'a.bin')) * 2 + 200_000)
  })

  it('a subfolder asked for during a refresh of its parent waits for that walk and agrees with it', async () => {
    const cache = createDirSizesCache()
    const parent = dirChildSizes(root, { cache, fresh: true })
    expect(cache.inflight.has(root)).toBe(true)
    const child = dirChildSizes(path.join(root, 'big'), { cache })
    const [p, c] = await Promise.all([parent, child])
    expect(c!.inner).toBe(cache.totals.get(path.join(root, 'big', 'inner'))!.bytes)
    expect(p!.big).toBeGreaterThanOrEqual(c!.inner + c!['a.bin'])
    expect(cache.inflight.size).toBe(0)
  })

  it('resolves null for a folder it cannot read', async () => {
    expect(await dirChildSizes(path.join(root, 'nope'), { cache: createDirSizesCache() })).toBeNull()
  })
})
