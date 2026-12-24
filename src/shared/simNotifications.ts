/**
 * What an apksim app has posted, as `notifications shell full` lists it. An app wrote every word and picture of
 * it, so all of it is bounded and re-typed here before anything draws it. The stock apksim has no pictures,
 * timers, segments or `card`; those fields are then missing.
 */
export interface SimNotification {
  key: string
  title: string
  text: string
  /** All of a long text, an inbox's lines, a conversation's messages. */
  bigText?: string
  subText?: string
  /** On the app's own clock: only good for telling whether it was posted again. */
  posted: number
  /** The time it shows, in epoch ms; 0 = none. A timer counts from it, or down to it. */
  when: number
  chronometer?: 'up' | 'down'
  /** Cannot be dismissed: a timer, a download, a running service. */
  ongoing: boolean
  /** `#rrggbb`. */
  color?: string
  /** 0 to 1, or -1 for "busy, no telling how long". */
  progress?: number
  /** A ProgressStyle's coloured stretches and its points, as shares of the whole. */
  segments?: { share: number; color?: string }[]
  points?: { at: number; color?: string }[]
  /** The labels of its buttons, in order. */
  actions: string[]
  /** Pictures, as data URLs. `icon` is the small one, white on nothing. */
  icon?: string
  largeIcon?: string
  picture?: string
  /** The app's own layout, drawn by the app: expanded, and as a banner when that differs. */
  card?: string
  headsUpCard?: string
  /** The app is in dark mode, so its `card` is dark. */
  night?: boolean
}

const PICTURE_MAX = 2_000_000
const LIST_MAX = 20

export function toNotifications(raw: unknown): SimNotification[] {
  if (!Array.isArray(raw)) return []
  return raw.slice(0, LIST_MAX).flatMap((r: Record<string, unknown> | null) => {
    const key = str(r?.key, 400)
    if (!r || !key) return []
    const n: SimNotification = {
      key,
      title: str(r.title, 200),
      text: str(r.text, 400),
      posted: positive(r.posted),
      when: positive(r.when),
      ongoing: r.ongoing === true,
      actions: list(r.actions, 5).map((a) => str(a, 60))
    }
    const bigText = str(r.bigText, 2000)
    if (bigText) n.bigText = bigText
    const subText = str(r.subText, 80)
    if (subText) n.subText = subText
    if (r.chronometer === 'up' || r.chronometer === 'down') n.chronometer = r.chronometer
    const color = hex(r.color)
    if (color) n.color = color
    if (typeof r.progress === 'number' && Number.isFinite(r.progress)) n.progress = r.progress < 0 ? -1 : Math.min(1, r.progress)
    const segments = list(r.segments, 40).map((s) => ({ length: positive((s as Raw)?.length), color: hex((s as Raw)?.color) }))
    const total = segments.reduce((sum, s) => sum + s.length, 0)
    if (total > 0) {
      n.segments = segments.filter((s) => s.length > 0).map((s) => ({ share: s.length / total, color: s.color }))
      n.points = list(r.points, 40).map((p) => ({ at: Math.min(1, positive((p as Raw)?.at) / total), color: hex((p as Raw)?.color) }))
    }
    for (const name of ['icon', 'largeIcon', 'picture', 'card', 'headsUpCard'] as const) {
      const url = picture(r[name])
      if (url) n[name] = url
    }
    if (r.night === true) n.night = true
    return [n]
  })
}

type Raw = Record<string, unknown> | null
const str = (v: unknown, max: number): string => (typeof v === 'string' ? v.slice(0, max) : '')
const positive = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0)
const list = (v: unknown, max: number): unknown[] => (Array.isArray(v) ? v.slice(0, max) : [])
/** Android's signed ARGB; 0 = none chosen. */
const hex = (v: unknown): string | undefined =>
  typeof v === 'number' && Number.isInteger(v) && v !== 0 ? `#${(v & 0xffffff).toString(16).padStart(6, '0')}` : undefined
/** Base64 of a PNG or a JPEG, told apart by how it starts. */
function picture(v: unknown): string | undefined {
  if (typeof v !== 'string' || v.length > PICTURE_MAX || !/^[A-Za-z0-9+/]+=*$/.test(v)) return undefined
  const type = v.startsWith('iVBORw0KGgo') ? 'png' : v.startsWith('/9j/') ? 'jpeg' : undefined
  return type && `data:image/${type};base64,${v}`
}
