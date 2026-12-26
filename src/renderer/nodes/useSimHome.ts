import { useCallback, useEffect, useRef, useState } from 'react'
import type { ApksimDeviceKey, SimApi, SimApp, SimAppsResult, SimStatus } from '@shared/sim'
import type { SimNotification } from '@shared/simNotifications'
import { appsOn, bayItems, newBanners, seenOf, type Seen } from '../lib/simHome'

export interface SimBanner {
  id: number
  app: SimApp
  note: SimNotification
}

const BANNER_MS = 6000
const BANNERS_MAX = 3

/**
 * The apps of one home screen. The node watches the app in front; this holds a second, picture-less view of
 * EVERY running app, for two reasons: core stops an app nobody watches, and a notification can come from any.
 * With `only`, a node opened straight on an app, it holds that one alone.
 */
export function useSimHome(sim: SimApi, nodeId: string, home: ApksimDeviceKey | undefined, atHome: boolean, only?: string) {
  const [list, setList] = useState<SimAppsResult | null>(null)
  const [running, setRunning] = useState<ReadonlySet<string>>(new Set())
  const [notes, setNotes] = useState<ReadonlyMap<string, SimNotification[]>>(new Map())
  const [banners, setBanners] = useState<SimBanner[]>([])
  const kept = useRef(new Map<string, () => void>())
  const apps = list && home ? appsOn(home, list.apps, only) : []
  const appsRef = useRef(apps)
  appsRef.current = apps

  const refresh = useCallback(async (): Promise<void> => {
    const res = await sim.apps().catch((): SimAppsResult => ({ apps: [], ok: false, hint: 'Could not list the apps.' }))
    setList(res)
  }, [sim])

  const dismiss = useCallback((id: number) => setBanners((b) => b.filter((x) => x.id !== id)), [])

  const nextId = useRef(1)
  const announce = useCallback(
    (udid: string, notes: SimNotification[]): void => {
      const app = appsRef.current.find((a) => a.udid === udid)
      if (!app || !notes.length) return
      const fresh = notes.map((note) => ({ id: nextId.current++, app, note }))
      // The same notification again replaces its banner instead of stacking a second.
      setBanners((b) => [...fresh, ...b.filter((x) => !fresh.some((f) => f.note.key === x.note.key && f.app.udid === x.app.udid))].slice(0, BANNERS_MAX))
      for (const { id } of fresh) setTimeout(() => dismiss(id), BANNER_MS)
    },
    [dismiss]
  )

  const release = useCallback((udid: string): void => {
    kept.current.get(udid)?.()
    kept.current.delete(udid)
    setRunning((s) => new Set([...s].filter((u) => u !== udid)))
    // They go with their app, as on a phone when it is force-stopped.
    setNotes((m) => new Map([...m].filter(([u]) => u !== udid)))
    setBanners((b) => b.filter((x) => x.app.udid !== udid))
  }, [])

  /** Keep `udid` running, and listen to it, until it ends or this node goes. */
  const keep = useCallback(
    (udid: string): void => {
      if (kept.current.has(udid)) return
      const viewer = `${nodeId}.home`
      let live = false
      let gone = false
      let seen: Seen | undefined
      const onStatus = (s: SimStatus): void => {
        if (gone) return
        if (s.phase === 'live') {
          if (!live) void refresh() // its icon may be new
          live = true
          setRunning((r) => (r.has(udid) ? r : new Set([...r, udid])))
          if (s.notifications) {
            announce(udid, newBanners(seen, s.notifications))
            seen = seenOf(s.notifications)
            const now = s.notifications
            setNotes((m) => (m.get(udid) === now ? m : new Map(m).set(udid, now)))
            // A banner shows its notification as it is now, and goes with it.
            setBanners((b) =>
              b.some((x) => x.app.udid === udid)
                ? b.flatMap((x) => {
                    const note = x.app.udid === udid ? now.find((n) => n.key === x.note.key) : x.note
                    return note ? [{ ...x, note }] : []
                  })
                : b
            )
          } else seen = undefined
        } else if (live && (s.phase === 'shutdown' || s.phase === 'error')) release(udid)
      }
      const offStatus = sim.onStatus(udid, onStatus)
      // Core waits for one answer per view of a frame; without this the picture of the app in front would stall.
      const offFrame = sim.onFrame(udid, () => sim.ackFrame(udid))
      kept.current.set(udid, () => {
        gone = true
        offStatus()
        offFrame()
        sim.detach(udid, viewer)
      })
      void sim.attach(udid, viewer, { level: 'off' }).then(onStatus).catch(() => undefined)
    },
    [sim, nodeId, announce, refresh, release]
  )

  // Another home screen, or none: let go of everything. The apps stop a while later unless somebody watches.
  useEffect(() => {
    const held = kept.current
    return () => {
      for (const off of held.values()) off()
      held.clear()
      setRunning(new Set())
      setNotes(new Map())
      setBanners([])
    }
  }, [home, only, sim])

  // Looked up when the home screen comes up and when the window comes back (an agent may have added an app).
  useEffect(() => {
    if (!home) return
    void refresh()
    if (!atHome) return
    const again = (): void => void refresh()
    window.addEventListener('focus', again)
    return () => window.removeEventListener('focus', again)
  }, [home, only, atHome, refresh])

  // `home` and `only` too: a change of either let go of everything above, also of an app that is still up.
  const up = apps.filter((a) => a.running).map((a) => a.udid).join(' ')
  useEffect(() => {
    for (const udid of up.split(' ')) if (udid) keep(udid)
  }, [up, keep, home, only])

  return { list, apps, running, banners, bay: bayItems(apps, notes), refresh, keep, release, dismiss }
}
