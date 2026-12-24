import { APKSIM_DEVICES, isApksim, type ApksimDeviceKey, type SimApp, type SimNotification } from '@shared/sim'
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

export const appsOn = (home: ApksimDeviceKey, apps: readonly SimApp[]): SimApp[] =>
  apps.filter((a) => a.screen === home).sort((a, b) => a.name.localeCompare(b.name) || a.udid.localeCompare(b.udid))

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
  return items.filter((n) => (n.title || n.text) && (!before.has(n.key) || (!n.ongoing && before.get(n.key) !== n.posted)))
}
