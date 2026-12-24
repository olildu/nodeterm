// `open-simulator --apk` and the `sim` verb end to end against the REAL android-helper and apksim.
// Skipped unless an APK is named (apksim needs Apple silicon):
//
//   npm run build:android-helper
//   NODETERM_TEST_APKSIM_APK=/abs/app.apk npx vitest run src/core/sim/control.realapksim.test.ts
//
// Use an app with at least one labelled button; Flutter is fine. It runs under its
// own name (`nodeterm-e2e`), which the test starts and stops; other instances are never touched.
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { IPC } from '../../shared/ipc'
import type { SimStatus } from '../../shared/sim'
import { testTmpDir } from '../test-tmp'
import { createOpenSimulatorPrep, createSimControl } from './control'
import type { HelperChild } from './helper-process'
import { createSimService, parseAndroidList } from './service'

const APK = process.env.NODETERM_TEST_APKSIM_APK
const ID = 'apksim:nodeterm-e2e'
const SCRIPT = path.resolve(__dirname, '../../../resources/bin/android-helper.cjs')
const run = APK && fs.existsSync(SCRIPT) ? describe : describe.skip

// The suite runs with a temporary HOME; apksim and its instances live under the real one.
const HOME = os.userInfo().homedir
// apksim keeps a warm process and its lock files in the user's temp folder, not in the suite's.
const REAL = { HOME, TMPDIR: process.platform !== 'darwin' ? os.tmpdir() : execFileSync('/usr/bin/getconf', ['DARWIN_USER_TEMP_DIR'], { encoding: 'utf8' }).trim() }
const list = (): Promise<ReturnType<typeof parseAndroidList>> =>
  new Promise((resolve) => {
    let out = ''
    const p = spawn(process.execPath, [SCRIPT, 'list'], { env: { ...process.env, ...REAL } })
    p.stdout.on('data', (b: Buffer) => (out += b))
    p.on('close', () => resolve(parseAndroidList(out)))
  })

const until = async <T>(what: string, get: () => T | undefined, ms = 20_000): Promise<T> => {
  for (const end = Date.now() + ms; ; await new Promise((r) => setTimeout(r, 25))) {
    const v = get()
    if (v !== undefined) return v
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`)
  }
}

run('an apksim app through the sim service and verb', () => {
  it('installs an APK, streams it, drives it by label, restarts it, and stops it', async () => {
    const proj = fs.realpathSync(testTmpDir('simapksim-'))
    const statuses: SimStatus[] = []
    let frame: Buffer | undefined
    const svc = createSimService({
      isDarwin: true,
      helperPath: () => null,
      spawn: (bin, args, env) => spawn(bin, args, { stdio: ['pipe', 'pipe', 'pipe'], env: { ...(env ?? process.env), ...REAL } }) as unknown as HelperChild,
      listDevices: async () => ({ devices: [] }),
      boot: async () => ({ ok: false }),
      android: {
        launch: () => ({ bin: process.execPath, args: [SCRIPT] }),
        listDevices: list
      },
      send: (_to, channel, ...args) => {
        if (channel === IPC.simStatus(ID)) statuses.push(args[0] as SimStatus)
        if (channel === IPC.simFrame(ID)) {
          frame = args[0] as Buffer
          svc.ackFrame(1, ID)
        }
      },
      clientIds: () => [1]
    })
    try {
      const opened = await createOpenSimulatorPrep({ service: svc })({ args: { udid: ID, apk: APK! }, verified: true })
      expect(opened).toMatchObject({ args: { udid: ID } })
      svc.attach(1, ID, 'e2e', { level: 'active', scale: 0.5 })
      const live = await until('live status', () => statuses.find((s) => s.phase === 'live'))
      expect(live.device).toMatchObject({ udid: ID, platform: 'android', ready: true })
      expect((await until('first frame', () => frame)).subarray(12, 14).toString('hex')).toBe('ffd8')

      const control = createSimControl({
        service: svc,
        projectIdOfNode: () => 'p1',
        simulatorNodes: () => [{ id: 'sim1', title: 'apksim', udid: ID }],
        projectCwd: () => proj,
        tempDir: () => os.tmpdir(),
        resolvePath: async (cwd, raw) => ({ ok: true as const, abs: path.join(cwd!, raw) }),
        writeFile: (p, d) => fsp.writeFile(p, d)
      })
      const call = (args: Record<string, string>) => control({ nodeId: 'agent', args: { node: 'sim1', ...args }, verified: true })

      expect((await control({ nodeId: 'agent', args: { list: '' }, verified: true })).message).toMatch(new RegExp(`${ID} .*Booted`))
      // An app may show a splash screen with nothing on it first.
      let looked = await call({ describe: '' })
      let label: string | undefined
      for (let i = 0; i < 40 && !label; i++, await new Promise((r) => setTimeout(r, 250))) {
        looked = await call({ describe: '' })
        label = /^(?:Button|Element) "([^"]+)"/m.exec(looked.message ?? '')?.[1]
      }
      expect(looked.message).toMatch(/^screen [0-9a-f]{8} · \d+ elements?/)
      expect(label, looked.message).toBeTruthy()
      const tapped = await call({ 'tap-label': label! })
      expect(tapped.ok, `${label}: ${tapped.error}\n${looked.message}`).toBe(true)
      expect(await call({ press: 'back' })).toMatchObject({ ok: true })
      expect(await call({ press: 'home' })).toMatchObject({ ok: true })
      expect(await call({ describe: '' })).toMatchObject({ ok: false, error: expect.stringContaining('behind the home screen') })
      expect(await call({ press: 'recents' })).toMatchObject({ ok: true })
      expect(await call({ press: 'power' })).toMatchObject({ ok: false, error: expect.stringContaining('not available on apksim') })
      expect(await call({ screenshot: 'app.png', scale: '0.3' })).toMatchObject({ ok: true })
      expect(fs.readFileSync(path.join(proj, 'app.png')).subarray(0, 4).toString('hex')).toBe('89504e47')

      // A drag at mouse rate must not queue up behind the picture.
      const touch = (phase: string, y: number) => svc.command(1, ID, { cmd: 'touch', phase, x: 200, y })
      const moves = [touch('down', 200)]
      for (let i = 0; i < 60; i++) {
        await new Promise((r) => setTimeout(r, 16))
        moves.push(touch('move', 200 + i * 5))
      }
      const released = Date.now()
      moves.push(touch('up', 500))
      expect((await Promise.all(moves)).every((r) => r.ok)).toBe(true)
      expect(Date.now() - released).toBeLessThan(600)

      // The same APK again is "I rebuilt it": the running app is replaced, not doubled.
      const before = statuses.length
      expect(await svc.boot(ID, { apk: APK! })).toEqual({ ok: true })
      await until('live again', () => statuses.slice(before).find((s) => s.phase === 'live'))
    } finally {
      await svc.dispose()
    }
    const { devices } = await list()
    expect(devices.find((d) => d.udid === ID)).toMatchObject({ booted: false })
  }, 60_000)
})
