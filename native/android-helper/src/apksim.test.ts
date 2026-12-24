import { describe, expect, it } from 'vitest'
import { FrameParser, dataSlot, instanceOf, isRefusal, keyLine, launchArgs, parseDevice, parseLaunchInfo, parseNodes, parseNotifications, sendableKey, startFailure, textLines, validProfile } from './apksim-core'

const b64 = (s: string): string => Buffer.from(s, 'utf8').toString('base64')

describe('starting', () => {
  it('takes only names that cannot leave the folder or read as a flag', () => {
    expect(instanceOf('apksim:app-1f2a')).toBe('app-1f2a')
    for (const bad of ['apksim:', 'apksim:../x', 'apksim:--fresh', 'apksim:a/b', 'android:x']) expect(instanceOf(bad)).toBeNull()
  })
  it('gives every name its own data slot, in the letters apksim allows', () => {
    expect(dataSlot('My.App-1')).toMatch(/^[a-z][a-z0-9]{0,15}$/)
    expect(dataSlot('a')).not.toBe(dataSlot('b'))
  })
  it('passes the screen only when asked, and the APK last', () => {
    expect(launchArgs({ instance: 'a', apk: '/x/app.apk' })).not.toContain('--device')
    expect(launchArgs({ instance: 'a', apk: '/x/app.apk', profile: 'tablet' }).slice(-3)).toEqual(['--device', 'tablet', '/x/app.apk'])
  })
  it('accepts device names and exact sizes, never a flag', () => {
    for (const ok of ['phone', 'galaxy-s25', '411x891', '411x891@2.6', '1200x1920px@320dpi']) expect(validProfile(ok), ok).toBe(true)
    for (const bad of ['--fresh', '-x', '', 'a b', '1200x1920@320', '/tmp/x.json']) expect(validProfile(bad), bad).toBe(false)
  })
  it('says why a start failed in apksim\'s words', () => {
    expect(startFailure('[apksim] control port 5\n\tat x\n[apksim] exit 1: the launch failed: java.io.FileNotFoundException: /nofile.apk (No such file or directory)\n')).toBe(
      '/nofile.apk (No such file or directory)'
    )
    expect(startFailure('[apksim] jvm-main   83 ms\n[apksim] --device: unknown device: nonsense (phone)')).toBe('--device: unknown device: nonsense (phone)')
    expect(startFailure('noise')).toBe('')
  })
  it('reads what a running app says about itself', () => {
    expect(parseLaunchInfo('apk=/a=b.apk\nowner=nodeterm:x\n')).toEqual({ apk: '/a=b.apk', owner: 'nodeterm:x' })
    expect(parseDevice('phone 411x891 dp (822x1782 px); presets: phone')).toEqual({ width: 822, height: 1782, scale: 2 })
    expect(parseDevice('x 411x914 dp (1080x2400 px)')?.scale).toBeCloseTo(2.625, 2)
    // A size given with its density repeats the density.
    expect(parseDevice('393x852@3 393x852 dp @3.0 (1179x2556 px); presets: phone')).toEqual({ width: 1179, height: 2556, scale: 3 })
    expect(parseDevice('nope')).toBeNull()
    expect(['error: x', 'unknown command: y', 'usage: z', 'not found: Log in'].every(isRefusal)).toBe(true)
    expect(isRefusal('ok')).toBe(false)
  })
})

describe('the frame stream', () => {
  const frame = (w: number, h: number, jpeg: string): Buffer => {
    const b = Buffer.alloc(24)
    b.writeUInt32BE(20 + jpeg.length, 0)
    b.writeUInt32BE(w, 4)
    b.writeUInt32BE(h, 8)
    b.writeBigUInt64BE(1234n, 12)
    return Buffer.concat([b, Buffer.from(jpeg)])
  }
  it('finds the frames however the bytes are cut', () => {
    const all = Buffer.concat([Buffer.from('ok stream\n'), frame(822, 1782, 'full'), frame(((822 << 16) | 410) >>> 0, ((1782 << 16) | 890) >>> 0, 'half')])
    for (const size of [1, 3, 7, all.length]) {
      const p = new FrameParser()
      const got = []
      for (let i = 0; i < all.length; i += size) got.push(...p.push(all.subarray(i, i + size)))
      expect(got.map((f) => [f.width, f.height, f.deviceWidth, f.deviceHeight, f.micros, f.jpeg.toString()])).toEqual([
        [822, 1782, 822, 1782, 1234n, 'full'],
        [410, 890, 822, 1782, 1234n, 'half']
      ])
    }
  })
  it('gives up on a refusal and on bytes that are not a frame', () => {
    expect(() => new FrameParser().push(Buffer.from('error: no\n'))).toThrow('error: no')
    expect(() => new FrameParser().push(Buffer.from('ok stream\nhello world'))).toThrow(/unreadable frame/)
  })
})

describe('typing', () => {
  it('sends characters as text and the rest as Android keys', () => {
    expect(keyLine(0x04, [])).toBe(`type64 ${b64('a')}`)
    expect(keyLine(0x04, ['shift'])).toBe(`type64 ${b64('A')}`)
    expect(keyLine(0x04, ['cmd'])).toBe('key A 1 ctrl')
    expect(keyLine(0x2a, [])).toBe('key DEL 1')
    expect(keyLine(0x50, ['shift', 'ctrl'])).toBe('key DPAD_LEFT 1 shift ctrl')
    expect(keyLine(0x29, [])).toBe('back')
    expect(keyLine(0xe1, [])).toBeNull()
  })
  it('keeps every character, and a line break can never start a second command', () => {
    expect(textLines('hé 👍\n\tx')).toEqual([`type64 ${b64('hé 👍')}`, 'key ENTER', 'key TAB', `type64 ${b64('x')}`])
  })
})

describe('nodes tree', () => {
  const screen = { width: 411, height: 891 }
  const rec = (...r: string[]): string => r.join('\u001e') + '\u001e'
  it('reads a Flutter button by its label, in points', () => {
    const { flat, tree } = parseNodes(
      rec('0\tandroid.widget.FrameLayout\t\tv\t0,0,822,1782\t\t\t', '1\tandroid.widget.Button\t\tcfv\t32,1582,790,1702\t\tLog in\t'),
      2,
      screen
    )
    expect(flat[1]).toMatchObject({ label: 'Log in', role: 'Button', clickable: true, depth: 1, center: { x: 205.5, y: 821 } })
    expect(tree?.children?.[0].children?.[0].label).toBe('Log in')
  })
  it('names a field by its hint and never repeats a password', () => {
    const { flat } = parseNodes(
      rec('0\tandroid.widget.EditText\t\tcefv\t0,0,800,100\thello\t\tEmail', '0\tandroid.widget.EditText\t\tcefpv\t0,100,800,200\tsecret\t\tPassword'),
      2,
      screen
    )
    expect(flat[0]).toMatchObject({ role: 'TextField', label: 'Email', value: 'hello' })
    expect(flat[1]).toMatchObject({ label: 'Password', value: '', password: true })
  })
  it('marks what is scrolled away, closes siblings, and takes an empty reply as no screen', () => {
    const { flat, tree } = parseNodes(rec('0\ta.A\t\tv\t0,0,10,10\t\t\t', '1\ta.B\t\tv\t0,0,10,10\t\t\t', '1\ta.C\t\t\t0,0,10,10\tx\t\t'), 1, screen)
    expect(tree?.children?.[0].children?.map((e) => e.role)).toEqual(['B', 'C'])
    expect(flat[2]).toMatchObject({ offscreen: true })
    expect(flat[2].center).toBeUndefined()
    expect(parseNodes('', 1, screen).tree).toBeNull()
  })
})

describe('notifications', () => {
  it('reads the list, without the pictures', () => {
    const row = { key: '0|app|7|null|1', title: 'Ready', text: 'Tap', posted: 5, ongoing: false, headsUp: true, icon: 'iVBOR', actions: [] }
    expect(parseNotifications(b64(JSON.stringify([row, { title: 'no key' }, null])))).toEqual([
      { key: '0|app|7|null|1', title: 'Ready', text: 'Tap', posted: 5, ongoing: false }
    ])
    expect(parseNotifications('W10=')).toEqual([])
    expect(parseNotifications('unknown op')).toBeNull()
  })
  it('sends only a key that stays one word of the command', () => {
    expect(sendableKey('0|app|7|tag|1')).toBe(true)
    for (const bad of ['', 'a b', 'a\nquit']) expect(sendableKey(bad)).toBe(false)
  })
})
