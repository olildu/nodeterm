import { describe, expect, it } from 'vitest'
import type { SimApp  } from '@shared/sim'
import type { SimNotification } from '@shared/simNotifications'
import { ageOf, appsOn, bayItems, bayScope, homeOf, newBanners, seenOf, timerText } from './simHome'

const app = (udid: string, name: string, screen: SimApp['screen']): SimApp => ({ udid, name, screen, running: false })
const note = (o: Partial<SimNotification> = {}): SimNotification => ({ key: 'k', title: 'Ready', text: '', posted: 1, when: 0, actions: [], ongoing: false, ...o })

describe('home screens', () => {
  it('keeps the apps of each device apart, by name', () => {
    const all = [app('apksim:b', 'Notes', 'phone'), app('apksim:a', 'Clock', 'phone'), app('apksim:c', 'Panel', 'nexus-7')]
    expect(appsOn('phone', all).map((a) => a.name)).toEqual(['Clock', 'Notes'])
    expect(appsOn('nexus-7', all).map((a) => a.name)).toEqual(['Panel'])
  })
  it('finds the way home for an app opened without one, turned or not, and none for other screens', () => {
    expect(homeOf(undefined, 'apksim:a', { width: 411, height: 891 })).toBe('phone')
    expect(homeOf(undefined, 'apksim:a', { width: 960, height: 600 })).toBe('nexus-7')
    expect(homeOf(undefined, 'apksim:a', { width: 800, height: 1280 })).toBeUndefined()
    expect(homeOf(undefined, 'android:Nexus_7', { width: 600, height: 960 })).toBeUndefined()
    expect(homeOf('phone', undefined, undefined)).toBe('phone')
  })
})

describe('banners', () => {
  it('says nothing about what was there already', () => {
    expect(newBanners(undefined, [note()])).toEqual([])
    expect(newBanners(seenOf([note()]), [note()])).toEqual([])
  })
  it('shows a new one, and one posted again', () => {
    expect(newBanners(new Map(), [note()])).toHaveLength(1)
    expect(newBanners(seenOf([note()]), [note({ posted: 2 })])).toHaveLength(1)
  })
  it('shows a running timer once, not every second', () => {
    const timer = note({ ongoing: true })
    expect(newBanners(new Map(), [timer])).toHaveLength(1)
    expect(newBanners(seenOf([timer]), [{ ...timer, posted: 2, text: '4:59' }])).toEqual([])
  })
  it('leaves out empty ones', () => {
    expect(newBanners(new Map(), [note({ title: '', text: '' })])).toEqual([])
  })
})

describe('the notification bay', () => {
  it('is there for a node opened straight on an app, with that app only', () => {
    const phone = { width: 411, height: 891 }
    expect(bayScope(undefined, 'apksim:a', phone, true)).toEqual({ home: 'phone', only: 'apksim:a' })
    const all = [app('apksim:a', 'Clock', 'phone'), app('apksim:b', 'Notes', 'phone')]
    expect(appsOn('phone', all, 'apksim:a').map((a) => a.name)).toEqual(['Clock'])
  })
  it('has every app of a home screen, whatever is in front', () => {
    expect(bayScope('phone', 'apksim:a', undefined, false)).toEqual({ home: 'phone' })
  })
  it('is not there while such an app is down, nor for other devices', () => {
    expect(bayScope(undefined, 'apksim:a', { width: 411, height: 891 }, false)).toEqual({})
    expect(bayScope(undefined, 'android:Nexus_7', { width: 600, height: 960 }, true)).toEqual({})
    expect(bayScope(undefined, undefined, undefined, false)).toEqual({})
  })
  it('mixes the apps, newest first, and drops empty and foreign ones', () => {
    const apps = [app('apksim:a', 'A', 'phone'), app('apksim:b', 'B', 'phone')]
    const notes = new Map([
      ['apksim:a', [note({ key: '1', title: 'old', when: 10 }), note({ key: '2', title: 'no time' }), note({ key: '3', title: '', when: 99 })]],
      ['apksim:b', [note({ key: '1', title: 'new', when: 20 }), note({ key: '2', title: 'timer', when: 5, ongoing: true })]],
      ['apksim:gone', [note({ title: 'x', when: 50 })]]
    ])
    expect(bayItems(apps, notes).map((i) => `${i.app.name} ${i.note.title}`)).toEqual(['B timer', 'B new', 'A old', 'A no time'])
  })
})

describe('times on a notification', () => {
  it('writes ages as Android does', () => {
    expect([0, 59, 60, 3600, 90_000].map((s) => ageOf(0, s * 1000))).toEqual(['now', 'now', '1m', '1h', '1d'])
  })
  it('counts up from its time, or down to it and past it', () => {
    expect(timerText({ when: 0, chronometer: 'up' }, 65_000)).toBe('1:05')
    expect(timerText({ when: 3_725_000, chronometer: 'down' }, 0)).toBe('1:02:05')
    expect(timerText({ when: 0, chronometer: 'down' }, 5_000)).toBe('−0:05')
  })
})
