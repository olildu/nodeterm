import { describe, expect, it } from 'vitest'
import { enginePid, instanceOf, slowNotice, keyFor, launchArgs, layersDisplay, parseCtlReply, parsePackages, parseProfileFile, parseViews, startFailure, validProfile } from './droidsim-core'

const view = (o: Record<string, unknown>): Record<string, unknown> => ({ class: 'android.view.View', bounds: [0, 0, 100, 100], shown: true, enabled: true, ...o })
const dump = (...windows: unknown[]): string => JSON.stringify({ windows })
const SCREEN = { width: 400, height: 800 }

describe('ids and argv', () => {
  it('takes an instance name that cannot read as a flag or a path', () => {
    expect(instanceOf('droidsim:my-app.1')).toBe('my-app.1')
    for (const bad of ['droidsim:', 'droidsim:-x', 'droidsim:../x', 'droidsim:a/b', 'android:x']) expect(instanceOf(bad)).toBeNull()
  })
  it('starts an APK, or the app already installed, in a window of fixed size and with no ANR kill', () => {
    expect(launchArgs({ instance: 'a', apk: '/t/x.apk', profile: 'tablet' })).toEqual(['apksim', '--', '/t/x.apk', '--instance', 'a', '--window', '--fixed-size', '--anr-timeout', '0', '--profile', 'tablet'])
    expect(launchArgs({ instance: 'a', pkg: 'org.x.y' }).slice(0, 4)).toEqual(['apksim', '--', 'run', 'org.x.y'])
  })
  it('knows a profile from a flag', () => {
    expect(validProfile('tablet')).toBe(true)
    expect(validProfile('/a/nexus7.json')).toBe(true)
    expect(validProfile('--fresh')).toBe(false)
  })
})

describe('the control socket', () => {
  it('reads OK with a binary payload, ERR, and refuses a cut-off reply', () => {
    expect(parseCtlReply(Buffer.from('OK 5\npong\n'))).toEqual({ ok: true, body: Buffer.from('pong\n') })
    expect(parseCtlReply(Buffer.from("ERR unknown command 'x'\n"))).toEqual({ ok: false, error: "unknown command 'x'" })
    expect(parseCtlReply(Buffer.from('OK 50\nshort'))).toBeNull()
    expect(parseCtlReply(Buffer.from('OK 5'))).toBeNull()
  })
  it('reads the display size off a layers reply', () => {
    expect(layersDisplay('{"display":{"width":1080,"height":2400},"liveLayers":4}')).toEqual({ width: 1080, height: 2400 })
    expect(layersDisplay('{}')).toBeNull()
  })
})

describe('instance files', () => {
  it('names the app installed last and ignores a hostile package name', () => {
    expect(parsePackages(JSON.stringify({ packages: [{ packageName: 'a.b', label: 'Old' }, { packageName: 'c.d', label: 'New' }] }))).toEqual({ pkg: 'c.d', label: 'New' })
    expect(parsePackages(JSON.stringify({ packages: [{ packageName: '--fresh' }] }))).toBeNull()
    expect(parsePackages('not json')).toBeNull()
  })
  it('keeps the screen profile of the last run', () => {
    expect(parseProfileFile('x = 1\nsysprop = ro.droidsim.device.profile_file=/p/tablet.json\n')).toBe('/p/tablet.json')
    expect(parseProfileFile('')).toBeNull()
  })
  it('gives the reason a start was refused, not the banner', () => {
    expect(startFailure('droidsim: org.x: profile phone: 1080x2400\ndroidsim: /t/app.apk: org.x has native code only for armeabi-v7a\n  more')).toBe('/t/app.apk: org.x has native code only for armeabi-v7a')
    expect(startFailure('droidsim: a.b: installed in instance x: Success\nFatal signal 10 (SIGBUS), code 1')).toMatch(/^The app crashed \(SIGBUS\)/)
    expect(startFailure('droidsim: a.b: installed in instance x: Success')).toBe('')
    expect(startFailure('droidsim: INSTALL_FAILED_VERSION_DOWNGRADE')).toMatch(/another instance name/)
  })
})

describe('the live window', () => {
  it('finds the app process by its exact launcher.conf, never the wrapper or a similar name', () => {
    const conf = '/U/me/.apksim/run/app/launcher.conf'
    const ps = [
      '  10 /U/me/.android/bin/android-cli apksim -- run a.b --instance app --window',
      '  11 /p/apksim/host/bin/apksim_engine --config /U/me/.apksim/run/app-2/launcher.conf --set x',
      `  12 /p/apksim/host/bin/apksim_engine --config ${conf} --set sysprop = a`,
      `  13 grep apksim_engine --config ${conf}`
    ].join('\n')
    expect(enginePid(ps, conf)).toBe(12)
    expect(enginePid(ps, '/U/me/.apksim/run/ap/launcher.conf')).toBeNull()
  })
  it('says why the picture is slow, and nothing while it is live', () => {
    expect(slowNotice('live')).toBe('')
    expect(slowNotice('no-permission')).toMatch(/Screen Recording/)
    for (const s of ['no-permission', 'no-window', 'hidden', 'failed'] as const) expect(slowNotice(s).length).toBeLessThanOrEqual(120)
  })
})

describe('keys', () => {
  it('sends characters as text, because droidsim reads a bare digit as a key code', () => {
    expect(keyFor(0x24, [])).toEqual({ text: '7' })
    expect(keyFor(0x04, ['shift'])).toEqual({ text: 'A' })
  })
  it('sends named keys and chords as key specs', () => {
    expect(keyFor(0x2a, [])).toEqual({ spec: 'DEL' })
    expect(keyFor(0x04, ['ctrl'])).toEqual({ spec: 'CTRL+A' })
    expect(keyFor(0x2b, ['shift'])).toEqual({ spec: 'SHIFT+TAB' })
    expect(keyFor(0x24, ['ctrl'])).toEqual({ spec: 'CTRL+14' })
  })
})

describe('the view tree', () => {
  it('maps pixels to points, reads labels and ids, and skips what is not shown', () => {
    const root = view({ bounds: [0, 0, 800, 1600], children: [
      view({ class: 'P3.a', text: '7', resourceId: 'x:id/btn_7', clickable: true, bounds: [100, 200, 300, 400] }),
      view({ text: 'hidden', shown: false }),
      view({ class: 'android.widget.TextView', text: 'below', bounds: [0, 1700, 100, 1800] })
    ] })
    const { flat } = parseViews(dump({ type: 1, focused: true, root }), 2, SCREEN)
    expect(flat).toHaveLength(3)
    expect(flat[1]).toMatchObject({ role: 'Button', label: '7', identifier: 'x:id/btn_7', center: { x: 100, y: 150 } })
    expect(flat[2]).toMatchObject({ label: 'below', offscreen: true })
  })
  it('reads only the dialog while one covers the activity, and keeps a dropdown that has no focus', () => {
    const app = { type: 1, focused: false, root: view({ text: 'behind' }) }
    const labels = (json: string): string[] => parseViews(json, 1, SCREEN).flat.map((e) => e.label)
    expect(labels(dump(app, { type: 2, focused: true, root: view({ text: 'dialog' }) }))).toEqual(['dialog'])
    expect(labels(dump({ ...app, focused: true }, { type: 1002, focused: false, root: view({ text: 'dropdown' }) }))).toEqual(['behind', 'dropdown'])
  })
  it('never reports what was typed into a password field', () => {
    const root = view({ class: 'android.widget.EditText', resourceId: 'x:id/password', text: 'hunter2' })
    const [el] = parseViews(dump({ focused: true, root }), 1, SCREEN).flat
    expect(el).toMatchObject({ role: 'TextField', value: '', password: true })
  })
  it('says when the app draws itself, so labels cannot exist', () => {
    const root = view({ children: [view({ class: 'io.flutter.embedding.android.FlutterView' })] })
    expect(parseViews(dump({ focused: true, root }), 1, SCREEN).selfDrawn).toBe(true)
    const full = [0, 0, 400, 800]
    const renamed = (cls: string) => parseViews(dump({ focused: true, root: view({ bounds: full, children: [view({ class: 'mp', bounds: full, children: [view({ class: cls, bounds: full })] })] }) }), 1, SCREEN).selfDrawn
    expect(renamed('dp')).toBe(true) // Flutter's view as R8 renamed it
    expect(renamed('android.widget.FrameLayout')).toBe(false) // a native screen still loading
  })
  it('does not call a button flush with the screen edge clipped', () => {
    const root = view({ bounds: [0, 0, 1080, 2400], children: [view({ desc: 'More options', bounds: [975, 20, 1080, 146] })] })
    const { flat } = parseViews(dump({ focused: true, root }), 2.625, { width: 411.43, height: 914.29 })
    expect(flat[1]).toMatchObject({ label: 'More options', clipped: false, offscreen: false })
  })
})
