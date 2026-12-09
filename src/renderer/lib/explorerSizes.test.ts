import { describe, expect, it } from 'vitest'
import type { DirEntry } from '@shared/types'
import { arrangeEntries, barPercent, formatBytes, isHiddenEntry, shownTotal } from './explorerSizes'

const d = (name: string): DirEntry => ({ name, dir: true })
const f = (name: string): DirEntry => ({ name, dir: false })
// The listing's own order: folders first, then files, each alphabetical.
const listing = [d('.claude'), d('code'), d('qa'), f('.DS_Store'), f('notes.md')]
const sizes = { '.claude': 4096, code: 3_000_000_000, qa: 62_000_000, '.DS_Store': 8192, 'notes.md': 900 }

describe('explorer sizes', () => {
  it('formats like du, 1024-based', () => {
    expect(formatBytes(512)).toBe('512 B')
    expect(formatBytes(84 * 1024)).toBe('84 KB')
    expect(formatBytes(14.6 * 1024 * 1024)).toBe('14.6 MB')
    expect(formatBytes(235 * 1024 * 1024)).toBe('235 MB')
    expect(formatBytes(3.24 * 1024 ** 3)).toBe('3.24 GB')
  })

  it('hides dotfiles unless asked, and keeps the listing order by name', () => {
    expect(isHiddenEntry('.vscode')).toBe(true)
    expect(arrangeEntries(listing, { showHidden: false, sort: 'name', sizes }).map((e) => e.name)).toEqual([
      'code',
      'qa',
      'notes.md'
    ])
    expect(arrangeEntries(listing, { showHidden: true, sort: 'name', sizes })).toEqual(listing)
  })

  it('sorts by size, largest first, files and folders together; unknown sizes keep their place last', () => {
    expect(arrangeEntries(listing, { showHidden: true, sort: 'size', sizes }).map((e) => e.name)).toEqual([
      'code',
      'qa',
      '.DS_Store',
      '.claude',
      'notes.md'
    ])
    const partial = { qa: 10 }
    expect(arrangeEntries(listing, { showHidden: false, sort: 'size', sizes: partial }).map((e) => e.name)).toEqual([
      'qa',
      'code',
      'notes.md'
    ])
    // No sizes at all (backend without them): the name order stands.
    expect(arrangeEntries(listing, { showHidden: false, sort: 'size', sizes: null }).map((e) => e.name)).toEqual([
      'code',
      'qa',
      'notes.md'
    ])
  })

  it('scales bars to the largest entry shown, and totals only what is shown', () => {
    const shown = arrangeEntries(listing, { showHidden: false, sort: 'name', sizes })
    expect(barPercent(sizes.code, shown, sizes)).toBe(100)
    expect(barPercent(sizes['notes.md'], shown, sizes)).toBe(0.5)
    expect(barPercent(undefined, shown, sizes)).toBe(0)
    expect(shownTotal(shown, sizes)).toBe(sizes.code + sizes.qa + sizes['notes.md'])
    expect(shownTotal(shown, null)).toBeUndefined()
  })
})
