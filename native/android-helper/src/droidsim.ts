/**
 * The droidsim controller: Google's Android-on-Mac runtime (a preview, `android apksim`), driven over
 * the same stdio protocol as an AVD. droidsim runs ONE app as a Mac process: no VM, no home screen.
 *
 * Screen, input and the view tree go through the instance's own control socket
 * (`~/.apksim/run/<instance>/control.sock`), not the `android` command: a socket call takes ~0.1 ms,
 * the command ~600 ms. Only starting an instance runs the command.
 *
 * MEASURED (0.1.0-bazel, M4, 1080x2400): `screenshot` ~49 ms, `layers` 0.1 ms, a touch step one vsync.
 * droidsim answers one request at a time, so its own `input swipe` would freeze the picture for the
 * whole drag: swipes here are sent step by step.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import readline from 'node:readline'
import { singleFlight } from './boot-guard'
import {
  BUTTONS,
  instanceOf,
  isDroidsimId,
  keyFor,
  launchArgs,
  layersDisplay,
  parseCtlReply,
  parsePackages,
  parseProfileFile,
  parseViews,
  slowNotice,
  startFailure,
  validProfile,
  type InstalledApp
} from './droidsim-core'
import { encodeWait } from './pacing'
import { pidAlive } from './sdk'
import { WindowFeed } from './window-feed'
import { hitTest, stripChildren } from './uiautomator'
import { CmdError, MSG_FRAME, MSG_IMAGE, clamp, event, log, releaseLock, sendJson, sharp, sleep, takeLock, writeMsg } from './wire'

export { isDroidsimId }

const RUNTIME = 'Android 17 · droidsim (preview)'
/** droidsim logs every request, so an idle screen is polled slowly or the app's own log is buried. */
const IDLE_POLL_MS = 250
/** After a change or an input, poll at the stream's rate for this long. */
const HOT_MS = 1000
const OUTPUT_TAIL = 32 * 1024

// ─── the machine ─────────────────────────────────────────────────────────────────────────────

const runRoot = (): string => path.join(os.homedir(), '.apksim', 'run')
const socketOf = (instance: string): string => path.join(runRoot(), instance, 'control.sock')

/** A GUI app does not inherit the shell's PATH, so Homebrew's folders are looked at too. */
function findCli(): string | null {
  const dirs = [...(process.env.PATH ?? '').split(path.delimiter), '/opt/homebrew/bin', '/usr/local/bin', path.join(os.homedir(), '.local', 'bin')]
  for (const d of dirs) {
    if (!d) continue
    const f = path.join(d, 'android')
    try {
      fs.accessSync(f, fs.constants.X_OK)
      // The old SDK's `tools/android` has the same name and is not this CLI.
      if (!/[\\/]tools[\\/]android$/.test(fs.realpathSync(f))) return f
    } catch {
      /* not here */
    }
  }
  return null
}

function packInstalled(): boolean {
  const packs = path.join(os.homedir(), '.android', 'cli', 'packs')
  try {
    return fs.readdirSync(packs).some((v) => fs.existsSync(path.join(packs, v, 'apksim')))
  } catch {
    return false
  }
}

/** Never runs the command: with the pack missing, any `android apksim` call downloads ~600 MB. */
export function droidsimAvailability(): { ok: true; cli: string } | { ok: false; hint: string } {
  if (process.platform !== 'darwin' || process.arch !== 'arm64') return { ok: false, hint: 'droidsim needs a Mac with Apple silicon.' }
  const cli = findCli()
  if (!cli) return { ok: false, hint: 'Install it: brew install --cask android-cli && ANDROID_CLI_APKSIM=1 android apksim -- version' }
  if (!packInstalled()) return { ok: false, hint: 'Download it (about 600 MB): ANDROID_CLI_APKSIM=1 android apksim -- version' }
  return { ok: true, cli }
}

/** One request to a running instance. Rejects when nothing answers. */
function ctl(instance: string, line: string, timeoutMs = 10_000): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    const c = net.connect(socketOf(instance))
    c.setTimeout(timeoutMs, () => c.destroy(new Error('droidsim did not answer')))
    c.on('data', (b: Buffer) => chunks.push(b))
    c.on('error', reject)
    c.on('end', () => {
      const r = parseCtlReply(Buffer.concat(chunks))
      if (!r) reject(new Error('droidsim closed the connection'))
      else if (r.ok) resolve(r.body)
      else reject(new CmdError('input-failed', r.error))
    })
    c.end(`${line}\n`)
  })
}

const answers = (instance: string): Promise<boolean> =>
  fs.existsSync(socketOf(instance)) ? ctl(instance, 'ping', 2000).then(() => true, () => false) : Promise.resolve(false)

function readText(file: string): string {
  try {
    return fs.readFileSync(file, 'utf8')
  } catch {
    return ''
  }
}

const installedApp = (instance: string): InstalledApp | null =>
  parsePackages(readText(path.join(runRoot(), instance, 'data', 'system', 'packages.json')))

const displayName = (instance: string, app: InstalledApp | null): string => (app ? `${app.label} (${instance})` : instance)

/** `list` rows: every instance on this Mac that has an app or is running. */
export async function listDroidsim(): Promise<Record<string, unknown>[]> {
  let names: string[] = []
  try {
    names = fs.readdirSync(runRoot(), { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name)
  } catch {
    return []
  }
  const rows = await Promise.all(
    names.filter((n) => instanceOf(`droidsim:${n}`)).map(async (n) => {
      const app = installedApp(n)
      const up = await answers(n)
      if (!app && !up) return null
      return { udid: `droidsim:${n}`, name: displayName(n, app), runtime: RUNTIME, state: up ? 'Booted' : 'Shutdown' }
    })
  )
  return rows.filter((r): r is NonNullable<typeof r> => r !== null)
}

// ─── the controller ──────────────────────────────────────────────────────────────────────────

class DroidsimController {
  private facts: { width: number; height: number; density: number } | null = null
  private ready = false
  private state = ''
  private stopping = false
  private child: ChildProcess | null = null
  private output = ''
  private stagedApk = ''
  private monitorTimer: ReturnType<typeof setTimeout> | null = null
  private answeredAt = 0

  private want = { on: false, maxFps: 30, scale: 0.5, quality: 0.7 }
  private looping = false
  private wake: (() => void) | null = null
  private hotUntil = 0
  private refresh = true
  /** The live copy of the app's window; while its state is `live` no screenshot is taken. */
  private readonly feed: WindowFeed
  private notice = ''
  private noticeTimer: ReturnType<typeof setTimeout> | null = null
  private lastJpeg: Buffer | null = null
  private encoding: Promise<void> | null = null

  private inputQueue: Promise<unknown> = Promise.resolve()
  private readQueue: Promise<unknown> = Promise.resolve()
  private nextImageId = 1
  /** Moves queued but not sent; only the last one matters. */
  private waitingMove: Record<string, unknown>[] | null = null
  private finger: { x: number; y: number } | null = null

  constructor(
    private readonly instance: string,
    private readonly ownedFile: string
  ) {
    this.feed = new WindowFeed(
      path.join(runRoot(), instance, 'launcher.conf'),
      (payload) => {
        if (!this.want.on || !this.ready || process.stdout.writableNeedDrain) return
        this.lastJpeg = null
        writeMsg(MSG_FRAME, payload)
      },
      (state) => {
        log('window feed:', state)
        this.refresh = state !== 'live'
        this.wake?.()
        // A window that is only starting should not flash a warning.
        if (this.noticeTimer) clearTimeout(this.noticeTimer)
        this.noticeTimer = setTimeout(() => this.setNotice(slowNotice(this.feed.state)), state === 'live' ? 0 : 1500)
      }
    )
  }

  private setNotice(notice: string): void {
    if (notice === this.notice || !this.ready) return
    this.notice = notice
    event('surfaces-changed', { notice })
  }

  private get scale(): number {
    return (this.facts?.density ?? 160) / 160
  }

  private get name(): string {
    return displayName(this.instance, installedApp(this.instance))
  }

  private deviceBody(): Record<string, unknown> {
    const w = this.facts?.width ?? 0
    const h = this.facts?.height ?? 0
    const s = this.scale
    return {
      udid: `droidsim:${this.instance}`,
      name: this.name,
      runtime: RUNTIME,
      state: this.state || 'Shutdown',
      platform: 'android',
      pixelWidth: w,
      pixelHeight: h,
      pointWidth: Math.round((w / s) * 100) / 100,
      pointHeight: Math.round((h / s) * 100) / 100,
      scale: s,
      ready: this.ready,
      streaming: this.want.on,
      notice: this.notice,
      owned: this.ownedPid() !== null,
      pid: process.pid
    }
  }

  private setState(state: string): void {
    if (state === this.state) return
    this.state = state
    event('device-state', { state, booted: state === 'Booted' })
  }

  // ── ownership: nodeterm stops only a run it started ──

  /** The live process nodeterm started for this instance; the record outlives a helper crash. */
  private ownedPid(): number | null {
    if (this.child?.pid && this.child.exitCode === null && this.child.signalCode === null) return this.child.pid
    const pid = Number(readText(this.ownedFile))
    return Number.isInteger(pid) && pid > 0 && pidAlive(pid) ? pid : null
  }

  private setOwned(pid: number | null): void {
    try {
      if (pid === null) fs.rmSync(this.ownedFile, { force: true })
      else fs.writeFileSync(this.ownedFile, String(pid), { mode: 0o600 })
    } catch (e) {
      log('ownership record:', (e as Error).message)
    }
  }

  // ── monitor ──

  start(): void {
    void this.monitor()
  }

  private async monitor(): Promise<void> {
    if (this.stopping) return
    try {
      // The stream already proves the instance is alive; ask only when it has been silent.
      if (this.ready && Date.now() - this.answeredAt > 4000) {
        if (await answers(this.instance)) this.answeredAt = Date.now()
        else this.lost()
      } else if (!this.ready) {
        if (await answers(this.instance)) await this.adopt()
        else this.setState(this.child ? 'Booting' : 'Shutdown')
      }
    } catch (e) {
      log('monitor:', (e as Error).message)
    }
    if (!this.stopping) this.monitorTimer = setTimeout(() => void this.monitor(), this.ready ? 1500 : 300)
  }

  private async adopt(): Promise<void> {
    this.setState('Booting')
    const windows = (await this.call('windows')).toString('utf8')
    if (!/"shown": ?true/.test(windows)) return // the app has not drawn yet; the monitor asks again
    await this.readDisplay()
    this.ready = true
    this.dropStagedApk()
    this.setState('Booted')
    event('ready', { device: this.deviceBody() })
    this.startStream()
  }

  private lost(): void {
    if (!this.ready) return
    this.ready = false
    this.feed.stop()
    this.notice = ''
    this.finger = null
    this.wake?.()
    this.setState('Shutdown')
  }

  private async readDisplay(): Promise<void> {
    const d = JSON.parse((await this.call('display')).toString('utf8')) as Record<string, unknown>
    const n = (v: unknown): number => (typeof v === 'number' && v > 0 ? v : 0)
    if (!n(d.width) || !n(d.height)) throw new CmdError('setup-failed', 'droidsim did not report its display size.')
    this.facts = { width: n(d.width), height: n(d.height), density: n(d.densityDpi) || 160 }
  }

  private async call(line: string, timeoutMs?: number): Promise<Buffer> {
    const body = await ctl(this.instance, line, timeoutMs)
    this.answeredAt = Date.now()
    return body
  }

  private async input(line: string): Promise<void> {
    if (!this.ready) throw new CmdError('not-ready', `${this.name} is not running.`)
    await this.call(line)
    this.hotUntil = Date.now() + HOT_MS
    this.wake?.()
  }

  // ── stream ──
  //
  // droidsim has no frame stream. `layers` carries a counter per app buffer, so its text changes
  // exactly when the picture may have: poll that, and take the (expensive) screenshot only then.

  private startStream(): void {
    this.refresh = true
    this.wake?.()
    if (!this.looping) {
      this.looping = true
      void this.streamLoop().finally(() => (this.looping = false))
    }
  }

  private pause(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(t)
        this.wake = null
        resolve()
      }
      const t = setTimeout(done, ms)
      this.wake = done
    })
  }

  private async streamLoop(): Promise<void> {
    let seen = ''
    while (this.want.on && this.ready && !this.stopping) {
      const started = Date.now()
      try {
        const layers = (await this.call('layers')).toString('utf8')
        if (!this.feed.running) void this.feed.set(this.want, this.facts!)
        if (this.feed.state === 'live') {
          await this.followDisplay(layers)
          this.refresh = false
          await this.pause(IDLE_POLL_MS)
          continue
        }
        if (layers !== seen || this.refresh) {
          if (layers !== seen) this.hotUntil = started + HOT_MS
          await this.followDisplay(layers)
          const at = Date.now()
          const png = await this.call('screenshot')
          const force = this.refresh
          seen = layers
          this.refresh = false
          await this.encoding
          this.encoding = this.sendFrame(png, at, force)
        }
      } catch (e) {
        if (this.stopping || !this.ready) return
        if (!(await answers(this.instance))) return this.lost()
        event('error', { code: 'stream-failed', message: `droidsim screen: ${(e as Error).message}` })
        await this.pause(1000)
      }
      const hot = Date.now() < this.hotUntil
      const wait = hot ? encodeWait(started, Date.now(), this.want.maxFps) : IDLE_POLL_MS
      if (wait > 0 && !this.refresh) await this.pause(wait)
    }
  }

  private async followDisplay(layers: string): Promise<void> {
    const d = layersDisplay(layers)
    if (!d || !this.facts || (d.width === this.facts.width && d.height === this.facts.height)) return
    await this.readDisplay()
    const { pixelWidth, pixelHeight, pointWidth, pointHeight, scale } = this.deviceBody()
    void this.feed.set(this.want, this.facts)
    event('surfaces-changed', { pixelWidth, pixelHeight, pointWidth, pointHeight, scale })
  }

  private async sendFrame(png: Buffer, at: number, force: boolean): Promise<void> {
    try {
      const w = Math.max(2, Math.round(this.facts!.width * this.want.scale))
      const { data, info } = await sharp()(png)
        .resize(w)
        .flatten({ background: '#000' })
        .jpeg({ quality: Math.round(this.want.quality * 100) })
        .toBuffer({ resolveWithObject: true })
      if (!this.want.on || (!force && this.lastJpeg?.equals(data))) return
      if (process.stdout.writableNeedDrain) {
        this.refresh = true // a slow reader: drop this one, but send the final state later
        return
      }
      this.lastJpeg = data
      const head = Buffer.alloc(12)
      head.writeBigUInt64BE(BigInt(at) * 1000n, 0)
      head.writeUInt16BE(info.width, 8)
      head.writeUInt16BE(info.height, 10)
      writeMsg(MSG_FRAME, Buffer.concat([head, data]))
    } catch (e) {
      event('error', { code: 'stream-failed', message: `JPEG encode failed: ${(e as Error).message}` })
    }
  }

  // ── input ──

  private toPx(x: number, y: number, mustBeOnScreen: boolean): { x: number; y: number } {
    const f = this.facts
    if (!f || !this.ready) throw new CmdError('not-ready', `${this.name} is not running.`)
    const px = Math.round(x * this.scale)
    const py = Math.round(y * this.scale)
    if (mustBeOnScreen && (px < 0 || py < 0 || px >= f.width || py >= f.height)) {
      throw new CmdError('out-of-bounds', `(${x},${y}) is outside the ${Math.round(f.width / this.scale)}×${Math.round(f.height / this.scale)} screen`)
    }
    return { x: Math.min(f.width - 1, Math.max(0, px)), y: Math.min(f.height - 1, Math.max(0, py)) }
  }

  private async touch(phase: 'down' | 'move' | 'up', x: number, y: number): Promise<void> {
    if (phase !== 'down' && !this.finger) throw new CmdError('no-touch', `${phase} without a touch down`)
    const p = this.toPx(x, y, phase === 'down')
    this.finger = phase === 'up' ? null : p
    await this.input(`input ${phase} ${p.x} ${p.y}`)
  }

  private async swipe(r: { x1: number; y1: number; x2: number; y2: number; ms: unknown }): Promise<void> {
    const ms = clamp(r.ms, 1, 5000, 300)
    const start = Date.now()
    await this.touch('down', r.x1, r.y1)
    // By the clock, not by step count: a step takes a vsync, more while a screenshot is in the way.
    for (let t = 0; t < 1; ) {
      await sleep(8)
      t = Math.min(1, (Date.now() - start) / ms)
      await this.touch('move', r.x1 + (r.x2 - r.x1) * t, r.y1 + (r.y2 - r.y1) * t)
    }
    await this.touch('up', r.x2, r.y2)
  }

  /**
   * One character per request: droidsim drops a whole string when a character in it has no key and
   * the app gives it no editor. Never goes through the clipboard.
   */
  private async text(value: unknown): Promise<number> {
    const text = String(value ?? '')
    if (!text) throw new CmdError('bad-request', 'text: empty')
    const parts = [...new Intl.Segmenter().segment(text)].map((s) => s.segment)
    for (const ch of parts) {
      await this.input(ch === '\n' || ch === '\r\n' ? 'input key ENTER' : ch === '\t' ? 'input key TAB' : `input text ${JSON.stringify(ch)}`)
    }
    return parts.length
  }

  private async key(r: Record<string, unknown>): Promise<void> {
    const mods = Array.isArray(r.mods) ? r.mods.map(String) : []
    const k = keyFor(Number(r.usage), mods)
    if (!k) throw new CmdError('bad-request', `key: usage 0x${Number(r.usage).toString(16)} has no droidsim equivalent`)
    if ('text' in k) {
      if (r.down !== false) await this.input(`input text ${JSON.stringify(k.text)}`)
      return
    }
    await this.input(`input ${r.down === true ? 'keydown' : r.down === false ? 'keyup' : 'key'} ${k.spec}`)
  }

  private async button(name: string): Promise<void> {
    const line = BUTTONS[name]
    if (!line) {
      throw new CmdError('bad-request', `button: ${name} is not available on droidsim, which runs one app with no home screen (it has back, volup, voldown). Use an Android emulator for the rest.`)
    }
    await this.input(line)
  }

  // ── screenshot / describe ──

  private async screenshot(id: unknown, r: Record<string, unknown>): Promise<void> {
    if (!this.ready || !this.facts) throw new CmdError('not-ready', `${this.name} is not running.`)
    const jpeg = r.format === 'jpeg'
    const scale = clamp(r.scale, 0.05, 1, 1)
    const png = await this.call('screenshot')
    const s = sharp()(png).resize(Math.max(1, Math.round(this.facts.width * scale)))
    const out = jpeg ? s.flatten({ background: '#000' }).jpeg({ quality: Math.round(clamp(r.quality, 0.05, 1, 0.85) * 100) }) : s.png()
    const { data, info } = await out.toBuffer({ resolveWithObject: true })
    const imageId = this.nextImageId++
    const head = Buffer.alloc(9)
    head.writeUInt32BE(imageId, 0)
    head[4] = jpeg ? 1 : 2
    head.writeUInt16BE(info.width, 5)
    head.writeUInt16BE(info.height, 7)
    writeMsg(MSG_IMAGE, Buffer.concat([head, data]))
    sendJson({ id, ok: true, imageId, format: jpeg ? 'jpeg' : 'png', width: info.width, height: info.height, bytes: data.length })
  }

  private async views(): Promise<{ parsed: ReturnType<typeof parseViews>; screen: { width: number; height: number }; ms: number }> {
    if (!this.ready || !this.facts) throw new CmdError('not-ready', `${this.name} is not running.`)
    const t0 = Date.now()
    const screen = { width: this.facts.width / this.scale, height: this.facts.height / this.scale }
    const parsed = parseViews((await this.call('dump-views')).toString('utf8'), this.scale, screen)
    if (parsed.selfDrawn && !parsed.flat.some((e) => e.label || e.value)) {
      throw new CmdError(
        'describe-failed',
        'This app draws its own screen (Flutter or a game), and droidsim cannot read its labels. Use --screenshot with --tap x,y, or run the app on an Android emulator.'
      )
    }
    return { parsed, screen, ms: Date.now() - t0 }
  }

  // ── boot ──

  /** `apk` installs (or updates) and starts it; without one the installed app starts again. */
  private boot = singleFlight(async (): Promise<Record<string, unknown>> => {
    const { apk, profile } = this.bootRequest
    // With an APK, a run that is up or starting is replaced: "I rebuilt it" must never be a no-op.
    if (this.child && !apk) return this.ready ? { alreadyRunning: true } : { booting: true }
    if (this.child || (await answers(this.instance))) {
      if (!apk) return { alreadyRunning: true }
      // A second run on one instance does not fail, it fights over the control socket.
      if (this.ownedPid() === null) {
        throw new CmdError('boot-failed', `${this.instance} is already running and nodeterm did not start it. Stop it first, or use another instance name.`)
      }
      await this.stopApp()
    }
    const found = droidsimAvailability()
    if (!found.ok) throw new CmdError('boot-failed', `droidsim is not installed. ${found.hint}`)
    if (profile && !validProfile(profile)) throw new CmdError('boot-failed', `Unknown droidsim profile ${profile}.`)
    const app = installedApp(this.instance)
    if (!apk && !app) throw new CmdError('boot-failed', `${this.instance} has no app installed. Choose an APK to run.`)
    const args = launchArgs({
      instance: this.instance,
      ...(apk ? { apk: this.stageApk(apk) } : { pkg: app!.pkg }),
      profile: profile ?? parseProfileFile(readText(path.join(runRoot(), this.instance, 'launcher.conf'))) ?? undefined
    })
    log(`boot: android ${args.join(' ')}`)
    this.output = ''
    const child = spawn(found.cli, args, {
      detached: true, // its own process group, so stopping reaches the engine too
      stdio: ['ignore', 'pipe', 'pipe'],
      // A background app: its window does not take the keyboard from what the user is typing in.
      env: { ...process.env, ANDROID_CLI_APKSIM: '1', SDL_MAC_BACKGROUND_APP: '1' }
    })
    this.child = child
    const keep = (b: Buffer): void => {
      this.output = (this.output + b.toString('utf8')).slice(-OUTPUT_TAIL)
    }
    child.stdout?.on('data', keep)
    child.stderr?.on('data', keep)
    child.once('error', (e) => this.exited(child, e.message))
    child.once('close', (code) => this.exited(child, startFailure(this.output) || (code ? `droidsim exited (code ${code}).` : '')))
    if (child.pid) this.setOwned(child.pid)
    this.setState('Booting')
    return { booting: true }
  })
  private bootRequest: { apk?: string; profile?: string } = {}

  private exited(child: ChildProcess, why: string): void {
    if (this.child !== child) return
    this.child = null
    this.setOwned(null)
    this.dropStagedApk()
    const started = this.ready
    this.lost()
    this.setState('Shutdown')
    // After the state: a state change clears the sentence the node shows.
    if (!this.stopping && why && !(started && child.exitCode === 0)) {
      event('error', { code: 'boot-failed', message: why })
    }
  }

  /** macOS can refuse droidsim a file under ~/Documents that nodeterm may read, so it gets a copy. */
  private stageApk(apk: string): string {
    this.dropStagedApk()
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nodeterm-droidsim-'))
    this.stagedApk = dir
    const copy = path.join(dir, 'app.apk')
    try {
      fs.copyFileSync(apk, copy, fs.constants.COPYFILE_FICLONE)
    } catch (e) {
      this.dropStagedApk()
      throw new CmdError('boot-failed', `Could not read ${apk}: ${(e as Error).message}`)
    }
    return copy
  }

  private dropStagedApk(): void {
    if (this.stagedApk) fs.rmSync(this.stagedApk, { recursive: true, force: true })
    this.stagedApk = ''
  }

  /** `quit` finishes the activities, so the app saves its state; a process that stays is terminated. */
  private async stopApp(): Promise<void> {
    const pid = this.ownedPid()
    if (pid === null) return
    await ctl(this.instance, 'quit', 800).catch(() => undefined)
    const gone = async (ms: number): Promise<boolean> => {
      for (const end = Date.now() + ms; Date.now() < end; await sleep(40)) if (!pidAlive(pid)) return true
      return !pidAlive(pid)
    }
    if (!(await gone(700))) {
      try {
        process.kill(-pid, 'SIGTERM')
      } catch {
        /* already gone */
      }
      await gone(400)
    }
    this.child = null
    this.setOwned(null)
    this.lost()
  }

  // ── dispatch ──

  async handle(raw: string): Promise<void> {
    let req: Record<string, unknown>
    try {
      req = JSON.parse(raw) as Record<string, unknown>
    } catch {
      return
    }
    if (!req || typeof req !== 'object') return
    const { id } = req
    const t0 = Date.now()
    const ok = (body: Record<string, unknown> = {}): void => {
      if (req.quiet !== true) sendJson({ id, ok: true, ...body })
    }
    const done = (): void => ok({ ms: Date.now() - t0 })
    const num = (k: string): number => {
      const v = req[k]
      if (typeof v !== 'number' || !Number.isFinite(v)) throw new CmdError('bad-request', `${String(req.cmd)}: ${k} must be a number`)
      return v
    }
    const exec = async (fn: () => Promise<void>): Promise<void> => {
      try {
        await fn()
      } catch (e) {
        sendJson({ id, ok: false, code: e instanceof CmdError ? e.code : 'failed', error: (e as Error).message })
      }
    }
    const queued = (q: 'inputQueue' | 'readQueue', fn: () => Promise<void>): void => {
      if (q === 'inputQueue' && !(req.cmd === 'touch' && req.phase === 'move')) this.waitingMove = null
      this[q] = this[q].then(() => exec(fn))
    }
    switch (req.cmd) {
      case 'ping':
        return ok({ t: Date.now() * 1000 })
      case 'info':
        return ok({ device: this.deviceBody() })
      case 'stream':
        this.want = {
          on: req.on !== false,
          maxFps: clamp(req.maxFps, 1, 120, this.want.maxFps),
          scale: clamp(req.scale, 0.05, 1, this.want.scale),
          quality: clamp(req.quality, 0.05, 1, this.want.quality)
        }
        if (this.ready && this.facts) void this.feed.set(this.want, this.facts)
        if (this.want.on && this.ready) this.startStream()
        else this.wake?.()
        return ok({ streaming: this.want.on, deviceReady: this.ready })
      case 'boot':
        return exec(async () => {
          this.bootRequest = {
            ...(typeof req.apk === 'string' ? { apk: req.apk } : {}),
            ...(typeof req.profile === 'string' ? { profile: req.profile } : {})
          }
          ok(await this.boot())
        })
      case 'touch': {
        // A drag sends ~60 moves a second and each may wait ~100 ms behind a screenshot, so moves that
        // have not left yet are merged into the newest one. Any other input closes the merge.
        if (req.phase === 'move') {
          try {
            num('x')
            num('y')
          } catch (e) {
            return sendJson({ id, ok: false, code: 'bad-request', error: (e as Error).message })
          }
        }
        if (req.phase === 'move' && this.waitingMove) {
          this.waitingMove.push(req)
          return
        }
        const batch = req.phase === 'move' ? [req] : null
        this.waitingMove = batch
        if (batch) {
          return queued('inputQueue', async () => {
            if (this.waitingMove === batch) this.waitingMove = null
            const last = batch[batch.length - 1]
            let failure: Error | null = null
            await this.touch('move', Number(last.x), Number(last.y)).catch((e: Error) => (failure = e))
            for (const m of batch) {
              if (failure) sendJson({ id: m.id, ok: false, code: (failure as CmdError).code ?? 'failed', error: (failure as Error).message })
              else if (m.quiet !== true) sendJson({ id: m.id, ok: true, ms: Date.now() - t0 })
            }
          })
        }
        return queued('inputQueue', async () => {
          const { phase } = req
          if (phase !== 'down' && phase !== 'move' && phase !== 'up') throw new CmdError('bad-request', 'touch: phase must be down, move or up')
          await this.touch(phase, num('x'), num('y'))
          done()
        })
      }
      case 'tap':
        return queued('inputQueue', async () => {
          await this.touch('down', num('x'), num('y'))
          await sleep(clamp(req.holdMs, 0, 5000, 40))
          await this.touch('up', num('x'), num('y'))
          done()
        })
      case 'swipe':
        return queued('inputQueue', async () => {
          await this.swipe({ x1: num('x1'), y1: num('y1'), x2: num('x2'), y2: num('y2'), ms: req.ms })
          done()
        })
      case 'pinch':
        return queued('inputQueue', async () => {
          const c = this.toPx(num('cx'), num('cy'), true)
          const px = (k: string): number => Math.round(num(k) * this.scale)
          await this.input(`input pinch ${c.x} ${c.y} ${px('r1')} ${px('r2')} ${Math.round(clamp(req.ms, 1, 5000, 400))}`)
          done()
        })
      case 'button':
        return queued('inputQueue', async () => {
          await this.button(String(req.name ?? ''))
          done()
        })
      case 'key':
        return queued('inputQueue', async () => {
          num('usage')
          await this.key(req)
          done()
        })
      case 'text':
        return queued('inputQueue', async () => ok({ typed: await this.text(req.text), pasted: 0, ms: Date.now() - t0 }))
      case 'screenshot':
        return queued('readQueue', () => this.screenshot(id, req))
      case 'describe':
        return queued('readQueue', async () => {
          const { parsed, screen, ms } = await this.views()
          // droidsim types through the Mac's keyboard and never shows one on the screen.
          ok({ ...(req.flat === false ? { tree: parsed.tree } : { elements: parsed.flat.map(stripChildren) }), count: parsed.flat.length, screen, keyboard: false, ms })
        })
      case 'describe-point':
        return queued('readQueue', async () => {
          const { parsed, ms } = await this.views()
          const hit = hitTest(parsed.flat, num('x'), num('y'))
          ok({ element: hit ? stripChildren(hit) : null, ms })
        })
      case 'quit':
        ok()
        return this.shutdown(0)
      default:
        return sendJson({ id, ok: false, code: 'unknown-command', error: `unknown command ${String(req.cmd)}` })
    }
  }

  async shutdown(code: number): Promise<void> {
    if (this.stopping) return
    this.stopping = true
    if (this.monitorTimer) clearTimeout(this.monitorTimer)
    this.feed.stop()
    this.wake?.()
    if (this.finger) await ctl(this.instance, `input up ${this.finger.x} ${this.finger.y}`, 300).catch(() => undefined)
    await this.stopApp()
    this.dropStagedApk()
    releaseLock()
    process.stdout.write('', () => process.exit(code))
    setTimeout(() => process.exit(code), 300).unref()
  }
}

export function attachDroidsim(id: string): number | null {
  const fatal = (code: string, message: string, exit: number): number => {
    event('error', { code, message, fatal: true })
    return exit
  }
  const instance = instanceOf(id)
  if (!instance) return fatal('device-not-found', `${id} is not a droidsim id (droidsim:<instance>).`, 4)
  if (!takeLock(`droidsim-helper-${instance}`)) return fatal('already-attached', `Another nodeterm controller already drives ${instance}.`, 3)
  const c = new DroidsimController(instance, path.join(os.tmpdir(), `nodeterm-droidsim-helper-${instance}.owned`))
  const rl = readline.createInterface({ input: process.stdin })
  rl.on('line', (line) => {
    if (line.trim()) void c.handle(line)
  })
  const stop = (): void => void c.shutdown(0)
  rl.on('close', stop)
  process.on('SIGTERM', stop)
  process.on('SIGINT', stop)
  process.stdout.on('error', stop)
  c.start()
  return null
}
