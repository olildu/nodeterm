import { describe, expect, it } from 'vitest'
import { toNotifications } from './simNotifications'

const PNG = 'iVBORw0KGgoAAAA='
describe('toNotifications', () => {
  it('keeps what a card needs, typed and bounded', () => {
    const [n] = toNotifications([{
      key: 'k', title: 't'.repeat(999), when: 5, posted: 'no', ongoing: true, color: -14776091, progress: 7, chronometer: 'down', html: '<b>',
      actions: ['Pause', 3], segments: [{ length: 30, color: 0 }, { length: 10, color: -1 }], points: [{ at: 20 }], card: PNG, largeIcon: '/9j/AAAA'
    }])
    expect(n).toEqual({
      key: 'k', title: 't'.repeat(200), text: '', when: 5, posted: 0, ongoing: true, color: '#1e88e5', progress: 1, chronometer: 'down',
      actions: ['Pause', ''], segments: [{ share: 0.75, color: undefined }, { share: 0.25, color: '#ffffff' }], points: [{ at: 0.5, color: undefined }],
      card: `data:image/png;base64,${PNG}`, largeIcon: 'data:image/jpeg;base64,/9j/AAAA'
    })
  })
  it('drops what is not a picture, a list or a notification', () => {
    expect(toNotifications([{ key: 'k', icon: '"><img>', picture: 'PHN2Zz4=', actions: 'x', progress: null }, null, {}])).toEqual([
      { key: 'k', title: '', text: '', when: 0, posted: 0, ongoing: false, actions: [] }
    ])
    expect(toNotifications('x')).toEqual([])
  })
})
