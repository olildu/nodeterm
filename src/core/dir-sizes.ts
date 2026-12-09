import { promises as fs } from 'fs'
import path from 'path'

/**
 * Disk usage of each entry in a folder, for the Explorer's size column.
 *
 * A Node walk rather than `du`, so it runs the same on every desktop platform (the Windows core has
 * no `du`). It counts what `du` counts: allocated blocks where the filesystem reports them
 * (`blocks * 512`, POSIX), else the apparent size (Windows reports no blocks). A hard-linked file is
 * counted once per call, as `du` does. Symlinks are never followed: a link costs its own entry, so a
 * link to `/` cannot turn one folder into the whole disk.
 *
 * Every folder the walk passes through is remembered with its total, so expanding a subfolder after
 * its parent was measured answers from memory instead of walking the same files again. A request
 * for a folder that a walk already in progress covers waits for that walk instead of starting a
 * second one. Unreadable entries count as 0: a size column must never fail the tree.
 */

/** How long a measured folder stays answerable from memory. A refresh (`fresh`) skips it. */
export const DIR_SIZE_TTL_MS = 10 * 60 * 1000
/** Parallel filesystem calls per walk: enough to keep an SSD busy, few enough to leave fds free. */
const WALK_CONCURRENCY = 32

export interface DirSizesCache {
  totals: Map<string, { bytes: number; at: number }>
  inflight: Map<string, Promise<void>>
}

export function createDirSizesCache(): DirSizesCache {
  return { totals: new Map(), inflight: new Map() }
}

const defaultCache = createDirSizesCache()

function within(child: string, parent: string): boolean {
  return child === parent || child.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep)
}

function limiter(max: number): <T>(fn: () => Promise<T>) => Promise<T> {
  let active = 0
  const queue: Array<() => void> = []
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    if (active >= max) await new Promise<void>((r) => queue.push(r))
    active++
    try {
      return await fn()
    } finally {
      active--
      queue.shift()?.()
    }
  }
}

function usage(st: { blocks?: number; size: number }): number {
  return typeof st.blocks === 'number' && st.blocks > 0 ? st.blocks * 512 : st.size
}

/** Walk `dir`, record its total and every subfolder's in `cache`, and resolve its total. */
async function walk(
  dir: string,
  cache: DirSizesCache,
  limit: <T>(fn: () => Promise<T>) => Promise<T>,
  seen: Set<string>,
  now: number
): Promise<number> {
  const st = await limit(() => fs.lstat(dir)).catch(() => null)
  if (!st) return 0
  let total = usage(st)
  const entries = await limit(() => fs.readdir(dir, { withFileTypes: true })).catch(() => [])
  const parts = await Promise.all(
    entries.map(async (e) => {
      const p = path.join(dir, e.name)
      if (e.isDirectory()) return walk(p, cache, limit, seen, now)
      const s = await limit(() => fs.lstat(p)).catch(() => null)
      if (!s) return 0
      if (s.nlink > 1) {
        const key = `${s.dev}:${s.ino}`
        if (seen.has(key)) return 0
        seen.add(key)
      }
      return usage(s)
    })
  )
  for (const n of parts) total += n
  cache.totals.set(dir, { bytes: total, at: now })
  return total
}

/**
 * Bytes used by each entry directly inside `dirPath`, keyed by entry name (hidden entries
 * included; the caller decides what to show). Resolves `null` when the folder cannot be read.
 * `fresh` drops what is remembered under `dirPath` first, which is what the Explorer's refresh asks.
 */
export async function dirChildSizes(
  dirPath: string,
  opts: { fresh?: boolean; cache?: DirSizesCache; now?: () => number } = {}
): Promise<Record<string, number> | null> {
  const cache = opts.cache ?? defaultCache
  const now = opts.now ?? Date.now
  const dir = path.resolve(dirPath)
  // A request over this folder or one above it, already running, fills in everything here: wait
  // for it. Taken BEFORE registering this request, so a request never waits for itself.
  const covering = [...cache.inflight.entries()].filter(([k]) => within(dir, k)).map(([, p]) => p)
  // Register at once, before any await, so a subfolder asked for a moment later waits for this
  // walk instead of starting its own over the same files.
  let release: () => void = () => {}
  const mine = new Promise<void>((r) => (release = r))
  cache.inflight.set(dir, mine)
  try {
    if (covering.length) await Promise.all(covering)
    if (opts.fresh) {
      for (const k of [...cache.totals.keys()]) if (within(k, dir)) cache.totals.delete(k)
    }
    let entries: import('fs').Dirent[]
    try {
      entries = await fs.readdir(dir, { withFileTypes: true })
    } catch {
      return null
    }
    const remembered = (p: string): number | undefined => {
      const hit = cache.totals.get(p)
      return hit && now() - hit.at < DIR_SIZE_TTL_MS ? hit.bytes : undefined
    }
    const missing = entries.filter((e) => e.isDirectory() && remembered(path.join(dir, e.name)) === undefined)
    if (missing.length) {
      const limit = limiter(WALK_CONCURRENCY)
      const seen = new Set<string>()
      const t = now()
      await Promise.all(missing.map((e) => walk(path.join(dir, e.name), cache, limit, seen, t)))
    }
    return await childTotals(dir, entries, cache)
  } finally {
    if (cache.inflight.get(dir) === mine) cache.inflight.delete(dir)
    release()
  }
}

async function childTotals(
  dir: string,
  entries: import('fs').Dirent[],
  cache: DirSizesCache
): Promise<Record<string, number>> {
  const out: Record<string, number> = {}
  await Promise.all(
    entries.map(async (e) => {
      const p = path.join(dir, e.name)
      if (e.isDirectory()) {
        out[e.name] = cache.totals.get(p)?.bytes ?? 0
        return
      }
      const s = await fs.lstat(p).catch(() => null)
      out[e.name] = s ? usage(s) : 0
    })
  )
  return out
}
