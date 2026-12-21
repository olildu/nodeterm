/**
 * Fork-only: "buzz when a turn finishes" — a trackpad buzz on this Mac (native haptic-helper) and
 * a push to the user's phone through an ntfy topic. settings.json is hand-editable and the topic
 * ends up in a URL, so it is read back through ntfy's own topic rule, never trusted as typed.
 */
import { DEFAULT_SETTINGS, type Settings } from './types'

/** ntfy's topic rule: 1–64 of letters, digits, `-` and `_`. */
const TOPIC_RE = /^[A-Za-z0-9_-]{1,64}$/

export const DONE_PUSH_SERVER = 'https://ntfy.sh'

/** The trackpad pattern: one half-second buzz (bursts, taps, tap gap ms, burst gap ms, strength). */
export const DONE_HAPTIC_ARGS = ['1', '25', '20', '0', '6'] as const

export function sanitizeDonePushTopic(v: unknown): string {
  if (typeof v !== 'string') return ''
  const topic = v.trim()
  return TOPIC_RE.test(topic) ? topic : ''
}

export type DoneBuzzSettings = Pick<Settings, 'doneHaptic' | 'donePushTopic'>

export function sanitizeDoneBuzzSettings(s: Partial<DoneBuzzSettings>): DoneBuzzSettings {
  return {
    doneHaptic: typeof s.doneHaptic === 'boolean' ? s.doneHaptic : DEFAULT_SETTINGS.doneHaptic,
    donePushTopic: sanitizeDonePushTopic(s.donePushTopic)
  }
}

/** The ntfy publish URL for a topic, or undefined when the topic is not a valid one. */
export function donePushUrl(topic: unknown): string | undefined {
  const t = sanitizeDonePushTopic(topic)
  return t ? `${DONE_PUSH_SERVER}/${t}` : undefined
}

/** Where haptic-helper lives: packaged `<Resources>/bin`, or the repo's `resources/bin` in dev. */
export function hapticHelperCandidates(resourcesPath: string | undefined, repoRoot: string | undefined): string[] {
  const out: string[] = []
  if (resourcesPath) out.push(`${resourcesPath}/bin/haptic-helper`)
  if (repoRoot) out.push(`${repoRoot}/resources/bin/haptic-helper`)
  return out
}
