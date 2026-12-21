import { describe, expect, it } from 'vitest'
import { donePushUrl, hapticHelperCandidates, sanitizeDoneBuzzSettings, sanitizeDonePushTopic } from './done-buzz'

describe('done-buzz settings', () => {
  it('keeps a valid ntfy topic and trims it', () => {
    expect(sanitizeDonePushTopic('  my-topic_42 ')).toBe('my-topic_42')
  })

  it('refuses topics ntfy would not accept or that could change the URL', () => {
    for (const bad of ['', 'a/b', 'a b', '../x', 'x?y=1', 'a'.repeat(65), 42, null, undefined]) {
      expect(sanitizeDonePushTopic(bad)).toBe('')
    }
  })

  it('defaults a missing or wrong-typed haptic switch to off', () => {
    expect(sanitizeDoneBuzzSettings({})).toEqual({ doneHaptic: false, donePushTopic: '' })
    expect(sanitizeDoneBuzzSettings({ doneHaptic: 'yes' as unknown as boolean })).toEqual({ doneHaptic: false, donePushTopic: '' })
    expect(sanitizeDoneBuzzSettings({ doneHaptic: true, donePushTopic: 'abc' })).toEqual({ doneHaptic: true, donePushTopic: 'abc' })
  })

  it('builds the publish URL only for a valid topic', () => {
    expect(donePushUrl('abc')).toBe('https://ntfy.sh/abc')
    expect(donePushUrl('a/b')).toBeUndefined()
  })

  it('looks for the helper in the packaged app first, then the repo', () => {
    expect(hapticHelperCandidates('/R', '/repo')).toEqual(['/R/bin/haptic-helper', '/repo/resources/bin/haptic-helper'])
    expect(hapticHelperCandidates(undefined, undefined)).toEqual([])
  })
})
