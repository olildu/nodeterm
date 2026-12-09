import { create } from 'zustand'
import type { ExplorerSort } from '../lib/explorerSizes'

// Which Explorer directories are expanded, per project — persisted so the tree comes back
// exactly as the user left it after closing/reopening the drawer or restarting the app.
// Values are absolute dir paths (remote paths for SSH projects). Stale paths (deleted dirs,
// removed projects) are harmless: a path that never renders never matters.

export const EXPLORER_EXPANDED_KEY = 'nodeterm.explorerExpanded'
// How the tree is shown (hidden files, sort), one setting for every project: it is how this person
// likes to read a folder, not a fact about any one folder.
export const EXPLORER_VIEW_KEY = 'nodeterm.explorerView'

interface ExplorerState {
  expandedByProject: Record<string, string[]>
  isExpanded(projectId: string, path: string): boolean
  setExpanded(projectId: string, path: string, open: boolean): void
  expandMany(projectId: string, paths: string[]): void
  /** Show dotfiles and dotfolders. Off by default. */
  showHidden: boolean
  sortBy: ExplorerSort
  setShowHidden(on: boolean): void
  setSortBy(sort: ExplorerSort): void
}

interface ExplorerView {
  showHidden: boolean
  sortBy: ExplorerSort
}

function loadView(): ExplorerView {
  try {
    const v = JSON.parse(localStorage.getItem(EXPLORER_VIEW_KEY) ?? '{}') as Partial<ExplorerView>
    return { showHidden: v.showHidden === true, sortBy: v.sortBy === 'size' ? 'size' : 'name' }
  } catch {
    return { showHidden: false, sortBy: 'name' }
  }
}

function saveView(v: ExplorerView): void {
  try {
    localStorage.setItem(EXPLORER_VIEW_KEY, JSON.stringify(v))
  } catch {
    /* same as expansion: a nicety, never fail the UI */
  }
}

function load(): Record<string, string[]> {
  try {
    const raw = localStorage.getItem(EXPLORER_EXPANDED_KEY)
    const parsed = raw ? (JSON.parse(raw) as Record<string, string[]>) : {}
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

function save(v: Record<string, string[]>): void {
  try {
    localStorage.setItem(EXPLORER_EXPANDED_KEY, JSON.stringify(v))
  } catch {
    /* quota/private-mode: expansion is a nicety, never fail the UI */
  }
}

export const useExplorer = create<ExplorerState>((set, get) => ({
  expandedByProject: load(),
  ...loadView(),
  setShowHidden: (on) =>
    set((s) => {
      saveView({ showHidden: on, sortBy: s.sortBy })
      return { showHidden: on }
    }),
  setSortBy: (sort) =>
    set((s) => {
      saveView({ showHidden: s.showHidden, sortBy: sort })
      return { sortBy: sort }
    }),
  isExpanded: (projectId, path) => (get().expandedByProject[projectId] ?? []).includes(path),
  setExpanded: (projectId, path, open) =>
    set((s) => {
      const cur = s.expandedByProject[projectId] ?? []
      const next = open ? (cur.includes(path) ? cur : [...cur, path]) : cur.filter((p) => p !== path)
      const expandedByProject = { ...s.expandedByProject, [projectId]: next }
      save(expandedByProject)
      return { expandedByProject }
    }),
  expandMany: (projectId, paths) =>
    set((s) => {
      const cur = s.expandedByProject[projectId] ?? []
      const next = [...cur, ...paths.filter((p) => !cur.includes(p))]
      const expandedByProject = { ...s.expandedByProject, [projectId]: next }
      save(expandedByProject)
      return { expandedByProject }
    })
}))
