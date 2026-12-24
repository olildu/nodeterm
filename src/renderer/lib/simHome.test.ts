import { describe, expect, it } from 'vitest'
import type { SimApp, SimNotification } from '@shared/sim'
import { appsOn, homeOf, newBanners, seenOf } from './simHome'

const app = (udid: string, name: string, screen: SimApp['screen']): SimApp => ({ udid, name, screen, running: false })
const note = (o: Partial<SimNotification> = {}): SimNotification => ({ key: 'k', title: 'Ready', text: '', posted: 1, ongoing: false, ...o })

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
