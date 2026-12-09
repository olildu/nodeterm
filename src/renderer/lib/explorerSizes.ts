import type { DirEntry } from '@shared/types'

/** Explorer size column: pure helpers (formatting, hidden filter, sort, bar width). */

export type ExplorerSort = 'name' | 'size'

/** A dotfile or dotfolder. `.git` never reaches the tree (fs-ops.listDir drops it). */
export function isHiddenEntry(name: string): boolean {
  return name.startsWith('.')
}

/** `du`-style, 1024-based: `512 B`, `84 KB`, `14.6 MB` (one decimal below 100), `235 MB`, `3.24 GB`. */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return ''
  if (bytes < 1024) return `${Math.round(bytes)} B`
  const kb = bytes / 1024
  if (kb < 1024) return `${Math.round(kb)} KB`
  const mb = kb / 1024
  if (mb < 1024) return `${mb < 100 ? mb.toFixed(1) : Math.round(mb)} MB`
  const gb = mb / 1024
  if (gb < 1024) return `${gb.toFixed(2)} GB`
  return `${(gb / 1024).toFixed(2)} TB`
}

/**
 * What a folder level shows, in order. Hidden entries go when `showHidden` is off. By name keeps the
 * listing's own order (folders first, then alphabetical). By size puts the largest first, folders
 * and files together, and falls back to that same order for entries with no size yet.
 */
export function arrangeEntries(
  entries: DirEntry[],
  opts: { showHidden: boolean; sort: ExplorerSort; sizes?: Record<string, number> | null }
): DirEntry[] {
  const shown = opts.showHidden ? entries : entries.filter((e) => !isHiddenEntry(e.name))
  const sizes = opts.sizes
  if (opts.sort !== 'size' || !sizes) return shown
  const order = new Map(shown.map((e, i) => [e.name, i]))
  return [...shown].sort((a, b) => {
    const sa = sizes[a.name]
    const sb = sizes[b.name]
    if (sa !== undefined && sb !== undefined && sa !== sb) return sb - sa
    if (sa !== undefined && sb === undefined) return -1
    if (sb !== undefined && sa === undefined) return 1
    return (order.get(a.name) ?? 0) - (order.get(b.name) ?? 0)
  })
}

/** Width of a row's size bar, in percent of the largest entry shown beside it (0 when unknown). */
export function barPercent(size: number | undefined, siblings: DirEntry[], sizes?: Record<string, number> | null): number {
  if (size === undefined || !sizes) return 0
  let max = 0
  for (const e of siblings) max = Math.max(max, sizes[e.name] ?? 0)
  if (max <= 0) return 0
  return Math.max(0.5, Math.min(100, (size / max) * 100))
}

/** Total of the entries shown (hidden ones count only when shown), or undefined while unknown. */
export function shownTotal(entries: DirEntry[], sizes?: Record<string, number> | null): number | undefined {
  if (!sizes) return undefined
  let sum = 0
  for (const e of entries) sum += sizes[e.name] ?? 0
  return sum
}
