import { APKSIM_DEVICES, isApksim, type ApksimDeviceKey, type SimApp } from '@shared/sim'
import type { SimNotification } from '@shared/simNotifications'
import type { Box } from './simPointer'

/**
 * The home screen of an apksim device (Phone, Nexus 7). apksim runs one process per app and has no device to
 * boot, so the home screen is nodeterm's own drawing: a node with `simHome` and no `simUdid` is at home, and
 * opening an app only sets `simUdid`. Everything that reads a node's device (agents, links) is unchanged.
 */

/** The screens in dp, as the apps report them. */
export const HOME_BOX: Record<ApksimDeviceKey, Box> = { phone: { width: 411, height: 891 }, 'nexus-7': { width: 600, height: 960 } }

export const homeLabel = (home: ApksimDeviceKey): string => APKSIM_DEVICES.find((d) => d.key === home)!.label

/** The home screen Home leads to: the node's own, else the one whose screen the app has (either way up). */
export function homeOf(saved: ApksimDeviceKey | undefined, udid: string | undefined, screen: Box | undefined): ApksimDeviceKey | undefined {
  if (saved) return saved
  if (!isApksim(udid) || !screen) return undefined
  const long = Math.round(Math.max(screen.width, screen.height))
  const short = Math.round(Math.min(screen.width, screen.height))
  return APKSIM_DEVICES.find(({ key }) => HOME_BOX[key].width === short && HOME_BOX[key].height === long)?.key
}

/**
 * Whose notifications a node shows. A node with a home screen: every app's on it. One opened straight on an app:
 * that app's only, and only while it runs, so it does not keep the other nodes' apps running.
 */
export function bayScope(
  saved: ApksimDeviceKey | undefined,
  udid: string | undefined,
  screen: Box | undefined,
  live: boolean
): { home?: ApksimDeviceKey; only?: string } {
  if (saved) return { home: saved }
  const home = live ? homeOf(undefined, udid, screen) : undefined
  return home ? { home, only: udid } : {}
}

/** The apps of a home screen, or just `only` of them. */
export const appsOn = (home: ApksimDeviceKey, apps: readonly SimApp[], only?: string): SimApp[] =>
  apps.filter((a) => (only ? a.udid === only : a.screen === home)).sort((a, b) => a.name.localeCompare(b.name) || a.udid.localeCompare(b.udid))

export interface BayItem {
  app: SimApp
  note: SimNotification
}

const hasContent = (n: SimNotification): boolean => !!(n.title || n.text || n.card)

/** The notification bay: every app's, what is going on now on top (as Android does), then the newest. */
export function bayItems(apps: readonly SimApp[], notes: ReadonlyMap<string, readonly SimNotification[]>): BayItem[] {
  return apps
    .flatMap((app) => (notes.get(app.udid) ?? []).filter(hasContent).map((note) => ({ app, note })))
    .sort((a, b) => Number(b.note.ongoing) - Number(a.note.ongoing) || b.note.when - a.note.when)
}

/** How long ago, as Android writes it. */
export function ageOf(when: number, now: number): string {
  const min = Math.floor((now - when) / 60_000)
  if (min < 1) return 'now'
  if (min < 60) return `${min}m`
  if (min < 24 * 60) return `${Math.floor(min / 60)}h`
  return `${Math.floor(min / (24 * 60))}d`
}

/** A running timer, up from its time or down to it (and past it, with a minus). */
export function timerText(note: Pick<SimNotification, 'when' | 'chronometer'>, now: number): string {
  const s = Math.trunc((note.chronometer === 'down' ? note.when - now : now - note.when) / 1000)
  const [h, m, sec] = [Math.floor(Math.abs(s) / 3600), Math.floor(Math.abs(s) / 60) % 60, Math.abs(s) % 60]
  const two = (n: number): string => String(n).padStart(2, '0')
  return `${s < 0 ? '−' : ''}${h ? `${h}:${two(m)}` : m}:${two(sec)}`
}

/** What to compare the next list with: when each notification was last posted, by key. */
export type Seen = ReadonlyMap<string, number>
export const seenOf = (items: readonly SimNotification[]): Seen => new Map(items.map((n) => [n.key, n.posted]))

/**
 * What gets a banner: a notification that is new, or was posted again, whatever importance the app gave it (this is
 * a developer's phone: a quiet one that went unseen reads as a broken one). An ongoing one (a timer, a download)
 * is rewritten every second, so only its first appearance counts. The first list is what was already there.
 */
export function newBanners(before: Seen | undefined, items: readonly SimNotification[]): SimNotification[] {
  if (!before) return []
  return items.filter((n) => hasContent(n) && (!before.has(n.key) || (!n.ongoing && before.get(n.key) !== n.posted)))
}
