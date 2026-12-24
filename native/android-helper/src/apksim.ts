/**
 * The apksim controller: one Android app as a Mac process (https://apksim.dev), behind the same stdio
 * protocol as an emulator (native/sim-helper/PROTOCOL.md → "apksim").
 *
 * nodeterm starts each app itself, headless, with a control port on 127.0.0.1. Input, screenshots and
 * labels are one-line commands there; `stream` turns a second connection into finished JPEG frames, so
 * nothing here captures a window or encodes a picture. Each instance keeps its APK and its app data, so
 * Boot starts it again signed in.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import readline from 'node:readline'
import {
  BUTTONS,
  FrameParser,
  instanceOf,
  isApksimId,
  isRefusal,
  keyLine,
  launchArgs,
  ownerOf,
  parseDevice,
  parseLaunchInfo,
  parseNodes,
  parseNotifications,
  sendableKey,
  startFailure,
  textLines,
  validProfile,
  type StreamFrame
} from './apksim-core'
import { singleFlight } from './boot-guard'
import { pidAlive } from './sdk'
import { hitTest, stripChildren, type ParsedDump } from './uiautomator'
import { CmdError, MSG_FRAME, MSG_IMAGE, clamp, event, log, releaseLock, sendJson, sharp, sleep, takeLock, writeMsg } from './wire'

export { isApksimId }

const RUNTIME = 'apksim'
const OUTPUT_TAIL = 32 * 1024
const STREAM_RETRY_MS = 500
const NOTIFICATIONS_MS = 1000
/** The launcher's icon, in pixels: about 48 points on a sharp screen. */
const ICON_PX = 144

// ─── the machine ─────────────────────────────────────────────────────────────────────────────

/** Where apksim keeps a folder per running app: the folder's name is the process id. */
const runRoot = (): string =>
  path.join(process.env.APKSIM_HOME || path.join(os.homedir(), 'Library', 'Application Support', 'apksim'), 'tmp')

/** nodeterm's own folder per instance: the APK it runs and how it was started. */
const instancesRoot = (): string => path.join(os.homedir(), 'Library', 'Application Support', 'nodeterm-apksim')
const folderOf = (instance: string): string => path.join(instancesRoot(), instance)
const apkOf = (instance: string): string => path.join(folderOf(instance), 'app.apk')
const iconOf = (instance: string): string => path.join(folderOf(instance), 'icon.png')

/** Runs `use` with a file name apksim can be told: a command is split at spaces, so never under "Application Support". */
async function withTempFile<T>(name: string, use: (file: string) => Promise<T>): Promise<T> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nodeterm-apksim-'))
  try {
    return await use(path.join(dir, name))
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

/** The apksim chosen in Settings, if any (a source build, or a script that starts one). */
const chosenCli = (): string => (process.env.NODETERM_APKSIM ?? '').trim().replace(/^~(?=\/)/, os.homedir())

function executable(f: string): boolean {
  try {
    fs.accessSync(f, fs.constants.X_OK)
    return fs.statSync(f).isFile()
  } catch {
    return false
  }
}

/** A GUI app does not inherit the shell's PATH, so Homebrew's folders are looked at too. */
function findCli(): string | null {
  for (const d of [...(process.env.PATH ?? '').split(path.delimiter), '/opt/homebrew/bin', path.join(os.homedir(), '.local', 'bin')]) {
    if (!d) continue
    const f = path.join(d, 'apksim')
    if (executable(f)) return f
  }
  return null
}

export function apksimAvailability(): { ok: true; cli: string } | { ok: false; hint: string } {
  if (process.platform !== 'darwin' || process.arch !== 'arm64') return { ok: false, hint: 'apksim needs a Mac with Apple silicon.' }
  const chosen = chosenCli()
  // Never the installed one in its place: the choice exists because that one lacks something.
  if (chosen) return path.isAbsolute(chosen) && executable(chosen) ? { ok: true, cli: chosen } : { ok: false, hint: `The apksim chosen in Settings is not there: ${chosen}` }
  const cli = findCli()
  return cli ? { ok: true, cli } : { ok: false, hint: 'Install it: brew install --cask aglose/apksim/apksim' }
}

function readText(file: string): string {
  try {
    return fs.readFileSync(file, 'utf8')
  } catch {
    return ''
  }
}

interface Running {
  pid: number
  port: number
  /** It has drawn its first frame. */
  drawn: boolean
}

/** Every app nodeterm started that is still running, by instance name. */
function runningApps(): Map<string, Running> {
  const out = new Map<string, Running>()
  let dirs: string[] = []
  try {
    dirs = fs.readdirSync(runRoot())
  } catch {
    return out
  }
  for (const d of dirs) {
    const pid = Number(d)
    if (!Number.isInteger(pid) || pid <= 0) continue
    const owner = parseLaunchInfo(readText(path.join(runRoot(), d, 'launch.info'))).owner ?? ''
    if (!owner.startsWith(ownerOf('')) || !pidAlive(pid)) continue
    const port = Number(readText(path.join(runRoot(), d, 'control.port')).trim())
    if (!(port > 0)) continue
    out.set(owner.slice(ownerOf('').length), { pid, port, drawn: fs.existsSync(path.join(runRoot(), d, 'first-frame')) })
  }
  return out
}

interface Saved {
  /** The APK file's own name, for people. */
  name?: string
  profile?: string
  /** The app's own name, as under its icon. Known once it has run. */
  label?: string
}

function readSaved(instance: string): Saved {
  try {
    const v = JSON.parse(readText(path.join(folderOf(instance), 'info.json'))) as Record<string, unknown>
    return {
      ...(typeof v.name === 'string' ? { name: v.name } : {}),
      ...(typeof v.profile === 'string' && validProfile(v.profile) ? { profile: v.profile } : {}),
      ...(typeof v.label === 'string' ? { label: v.label } : {})
    }
  } catch {
    return {}
  }
}

function displayName(instance: string): string {
  const { name } = readSaved(instance)
  return !name || instance === name || instance.startsWith(`${name}-`) ? (name ?? instance) : `${name} (${instance})`
}

/** `list` rows: every app nodeterm has run on this Mac. */
export function listApksim(): Record<string, unknown>[] {
  const running = runningApps()
  let names: string[] = []
  try {
    names = fs.readdirSync(instancesRoot())
  } catch {
    /* none yet */
  }
  return [...new Set([...names, ...running.keys()])]
    .filter((n) => instanceOf(`apksim:${n}`) && (running.has(n) || fs.existsSync(apkOf(n))))
    .sort()
    .map((n) => ({
      udid: `apksim:${n}`,
      name: displayName(n),
      runtime: RUNTIME,
      state: running.has(n) ? 'Booted' : 'Shutdown',
      // Its screen. An app somebody else started has no folder here, so its screen is not known.
      ...(fs.existsSync(apkOf(n)) ? { deviceType: readSaved(n).profile ?? 'phone' } : {})
    }))
}

/** The home screens' apps: those nodeterm keeps an APK for, with their icons. */
export function listApps(): Record<string, unknown>[] {
  const running = runningApps()
  let names: string[] = []
  try {
    names = fs.readdirSync(instancesRoot())
  } catch {
    /* none yet */
  }
  return names
    .filter((n) => instanceOf(`apksim:${n}`) && fs.existsSync(apkOf(n)))
    .sort()
    .map((n) => {
      const saved = readSaved(n)
      let icon = ''
      try {
        icon = fs.readFileSync(iconOf(n)).toString('base64')
      } catch {
        /* it has not run yet */
      }
      return { udid: `apksim:${n}`, name: saved.label ?? saved.name ?? n, screen: saved.profile ?? 'phone', running: running.has(n), ...(icon ? { icon } : {}) }
    })
}

// ─── the control channel ─────────────────────────────────────────────────────────────────────

/** One connection: a line out, a line back, in order. */
class Ctl {
  private readonly waiting: { resolve: (r: string) => void; reject: (e: Error) => void }[] = []
  private readonly socket: net.Socket
  private closed = false

  constructor(port: number, onClose: () => void) {
    this.socket = net.connect(port, '127.0.0.1')
    this.socket.setNoDelay(true)
    this.socket.on('error', () => undefined) // 'close' follows
    this.socket.once('close', () => {
      this.closed = true
      for (const w of this.waiting.splice(0)) w.reject(new CmdError('not-ready', 'The app is not running any more.'))
      onClose()
    })
    readline.createInterface({ input: this.socket }).on('line', (line) => this.waiting.shift()?.resolve(line)).on('error', () => undefined)
  }

  /** Rejects when apksim refuses the command. */
  async call(line: string, timeoutMs = 20_000): Promise<string> {
    if (this.closed) throw new CmdError('not-ready', 'The app is not running any more.')
    let timer: ReturnType<typeof setTimeout> | undefined
    const reply = await new Promise<string>((resolve, reject) => {
      this.waiting.push({ resolve, reject })
      // A late answer would be taken for the next command's, so a silent connection is ended.
      timer = setTimeout(() => {
        reject(new CmdError('input-failed', 'The app did not answer.'))
        this.close()
      }, timeoutMs)
      this.socket.write(`${line}\n`)
    }).finally(() => clearTimeout(timer))
    if (isRefusal(reply)) throw new CmdError('input-failed', reply.replace(/^error: /, '').slice(0, 300))
    return reply
  }

  close(): void {
    this.socket.destroy()
  }
}

// ─── the controller ──────────────────────────────────────────────────────────────────────────

interface Facts {
  width: number
  height: number
  scale: number
}

class ApksimController {
  private app: Running | null = null
  private inputs: Ctl | null = null
  /** Its own connection, so reading a big screen never holds up a tap. */
  private reads: Ctl | null = null
  private facts: Facts | null = null
  /** nodeterm started it, so its frame rate is ours to cap. */
  private ownApp = false
  private ready = false
  private state = ''
  private stopping = false
  private child: ChildProcess | null = null
  private output = ''
  private monitorTimer: ReturnType<typeof setTimeout> | null = null

  private want = { on: false, maxFps: 60, scale: 0.5, quality: 0.8 }
  private stream: { socket: net.Socket; quality: number } | null = null
  private pending: StreamFrame | null = null
  private sendTimer: ReturnType<typeof setTimeout> | null = null
  private sentAt = 0

  private inputQueue: Promise<unknown> = Promise.resolve()
  private readQueue: Promise<unknown> = Promise.resolve()
  private nextImageId = 1
  private finger: { x: number; y: number } | null = null
  /** Back or Home was pressed, so the app may be behind the home screen; the next tap brings it back. */
  private maybeHome = false
  private notifyTimer: ReturnType<typeof setTimeout> | null = null
  private notified = ''

  constructor(private readonly instance: string) {
    process.stdout.on('drain', () => this.sendPending())
  }

  private get name(): string {
    return displayName(this.instance)
  }

  private deviceBody(): Record<string, unknown> {
    const { width, height, scale } = this.facts ?? { width: 0, height: 0, scale: 1 }
    return {
      udid: `apksim:${this.instance}`,
      name: this.name,
      runtime: RUNTIME,
      state: this.state || 'Shutdown',
      platform: 'android',
      pixelWidth: width,
      pixelHeight: height,
      pointWidth: Math.round((width / scale) * 100) / 100,
      pointHeight: Math.round((height / scale) * 100) / 100,
      scale,
      ready: this.ready,
      streaming: this.want.on,
      owned: true,
      pid: process.pid
    }
  }

  private setState(state: string): void {
    if (state === this.state) return
    this.state = state
    event('device-state', { state, booted: state === 'Booted' })
  }

  // ── monitor ──

  start(): void {
    void this.monitor()
  }

  /** Waits for the app to appear. Once it is up, its connection closing says it ended. */
  private async monitor(): Promise<void> {
    if (this.stopping) return
    if (!this.ready) {
      const app = runningApps().get(this.instance)
      try {
        if (app?.drawn) await this.adopt(app)
        else this.setState(app || this.child ? 'Booting' : 'Shutdown')
      } catch (e) {
        log('adopt:', (e as Error).message)
        this.lost()
      }
    }
    if (!this.stopping) this.monitorTimer = setTimeout(() => void this.monitor(), this.ready ? 1500 : 150)
  }

  private async adopt(app: Running): Promise<void> {
    this.setState('Booting')
    const inputs = new Ctl(app.port, () => {
      if (this.inputs === inputs) this.lost()
    })
    this.app = app
    this.inputs = inputs
    this.reads = new Ctl(app.port, () => undefined)
    const facts = parseDevice(await inputs.call('device'))
    if (!facts) throw new CmdError('setup-failed', 'apksim did not report the screen size.')
    // The node shows 60 a second at most; apksim's own 120 would only heat the Mac. An app somebody else
    // started (a speed test, say) keeps its own rate: `sendPending` paces what we pass on.
    this.ownApp = fs.existsSync(apkOf(this.instance))
    if (this.ownApp) await inputs.call('maxfps 60')
    if (this.inputs !== inputs) return
    this.facts = facts
    this.ready = true
    this.setState('Booted')
    event('ready', { device: this.deviceBody() })
    this.applyStream()
    this.notified = ''
    void this.watchNotifications(this.reads)
    if (this.ownApp) void this.saveIcon(this.reads)
  }

  /** The app's name and icon for the home screen. Asked on every start: the APK may be a new one. */
  private async saveIcon(reads: Ctl | null): Promise<void> {
    if (!reads) return
    try {
      await withTempFile('icon.png', async (file) => {
        const label = /^ok (.+)$/.exec(await reads.call(`appicon ${file} ${ICON_PX}`))?.[1]
        fs.copyFileSync(file, iconOf(this.instance))
        if (label) this.save({ ...readSaved(this.instance), label: label.slice(0, 80) })
      })
      event('app-info')
    } catch (e) {
      log('icon:', (e as Error).message) // the home screen draws the first letter instead
    }
  }

  private save(saved: Saved): void {
    fs.writeFileSync(path.join(folderOf(this.instance), 'info.json'), JSON.stringify(saved))
  }

  /**
   * Asked, not listened for: apksim says "changed" only on the output of the process that started it, which
   * a helper that found the app running does not have. One question costs about 5 ms.
   */
  private async watchNotifications(reads: Ctl | null): Promise<void> {
    if (!reads || this.reads !== reads || this.stopping) return
    try {
      const reply = await reads.call('notifications shell full')
      if (this.reads !== reads) return
      if (reply !== this.notified) {
        this.notified = reply
        const items = parseNotifications(reply)
        if (!items) return // an apksim without this command
        event('notifications', { items })
      }
    } catch (e) {
      log('notifications:', (e as Error).message)
      return
    }
    this.notifyTimer = setTimeout(() => void this.watchNotifications(reads), NOTIFICATIONS_MS)
  }

  /** Opens a notification as a tap on it does, takes it away, or presses its Nth button (from 1). */
  private async notification(op: unknown, key: unknown, index: unknown): Promise<void> {
    const button = op === 'action' && Number.isInteger(index) ? ` ${index as number}` : ''
    if ((op !== 'open' && op !== 'dismiss' && !button) || typeof key !== 'string' || !sendableKey(key)) throw new CmdError('bad-request', 'notification: op must be open, dismiss or action, with its key')
    const reply = await this.live().inputs.call(`notifications ${op as string} ${key}${button}`)
    if (/^(no such|ongoing)/.test(reply)) throw new CmdError('input-failed', reply === 'ongoing' ? 'An ongoing notification stays until its app ends it.' : 'That notification is gone.')
    if (op === 'open') this.maybeHome = false
  }

  private lost(): void {
    if (this.notifyTimer) clearTimeout(this.notifyTimer)
    this.notifyTimer = null
    const { inputs, reads } = this
    this.ready = false
    this.app = null
    this.inputs = null
    this.reads = null
    this.finger = null
    this.maybeHome = false
    this.closeStream()
    inputs?.close()
    reads?.close()
    if (!this.child) this.setState('Shutdown')
  }

  private live(): { inputs: Ctl; reads: Ctl; facts: Facts } {
    if (!this.ready || !this.inputs || !this.reads || !this.facts) throw new CmdError('not-ready', `${this.name} is not running.`)
    return { inputs: this.inputs, reads: this.reads, facts: this.facts }
  }

  // ── stream ──

  private applyStream(): void {
    if (!this.want.on || !this.ready || !this.app || !this.facts) return this.closeStream()
    const quality = Math.round(this.want.quality * 100)
    if (this.stream?.quality !== quality) this.openStream(this.app.port, quality)
    // apksim scales by whole factors only, never below the size asked for.
    // Rounding 589.5 up to 590 would ask for more than half of 1179, and get the full size.
    const size = (n: number): number => (this.want.scale >= 1 ? 0 : Math.floor(n * this.want.scale))
    this.stream?.socket.write(`viewport ${size(this.facts.width)} ${size(this.facts.height)}\n`)
  }

  private openStream(port: number, quality: number): void {
    this.closeStream()
    const socket = net.connect(port, '127.0.0.1')
    const parser = new FrameParser()
    this.stream = { socket, quality }
    socket.write(`stream ${quality} bars\n`)
    socket.on('data', (chunk: Buffer) => {
      if (this.stream?.socket !== socket) return
      try {
        // Frames that arrived together are already late: only the newest is worth showing.
        const newest = parser.push(chunk).pop()
        if (!newest) return
        this.pending = newest
        this.sendPending()
      } catch (e) {
        event('error', { code: 'stream-failed', message: `apksim screen: ${(e as Error).message}` })
        socket.destroy()
      }
    })
    socket.on('error', () => undefined)
    socket.once('close', () => {
      if (this.stream?.socket !== socket) return
      this.stream = null
      setTimeout(() => {
        if (!this.stopping && !this.stream) this.applyStream()
      }, STREAM_RETRY_MS)
    })
  }

  private closeStream(): void {
    const s = this.stream
    this.stream = null
    this.pending = null
    if (this.sendTimer) clearTimeout(this.sendTimer)
    this.sendTimer = null
    s?.socket.destroy()
  }

  /** The newest frame, no faster than asked and never into a full pipe. The last one always goes out. */
  private sendPending(): void {
    const f = this.pending
    if (!f || this.sendTimer || process.stdout.writableNeedDrain) return
    const wait = this.ownApp && this.want.maxFps >= 60 ? 0 : this.sentAt + 1000 / this.want.maxFps - Date.now()
    if (wait > 1) {
      this.sendTimer = setTimeout(() => {
        this.sendTimer = null
        this.sendPending()
      }, wait)
      return
    }
    this.pending = null
    this.sentAt = Date.now()
    if (this.facts && (f.deviceWidth !== this.facts.width || f.deviceHeight !== this.facts.height)) void this.resized()
    const head = Buffer.alloc(12)
    head.writeBigUInt64BE(f.micros, 0)
    head.writeUInt16BE(f.width, 8)
    head.writeUInt16BE(f.height, 10)
    writeMsg(MSG_FRAME, Buffer.concat([head, f.jpeg]))
  }

  /** The app turned the screen, or an agent switched the device. */
  private async resized(): Promise<void> {
    const facts = await this.reads?.call('device').then(parseDevice, () => null)
    if (!facts || !this.facts || (facts.width === this.facts.width && facts.height === this.facts.height)) return
    this.facts = facts
    const { pixelWidth, pixelHeight, pointWidth, pointHeight, scale } = this.deviceBody()
    event('surfaces-changed', { pixelWidth, pixelHeight, pointWidth, pointHeight, scale })
    this.applyStream()
  }

  // ── input ──

  private toPx(x: number, y: number, mustBeOnScreen: boolean): { x: number; y: number } {
    const { facts: f } = this.live()
    const px = Math.round(x * f.scale)
    const py = Math.round(y * f.scale)
    if (mustBeOnScreen && (px < 0 || py < 0 || px >= f.width || py >= f.height)) {
      throw new CmdError('out-of-bounds', `(${x},${y}) is outside the ${Math.round(f.width / f.scale)}×${Math.round(f.height / f.scale)} screen`)
    }
    return { x: Math.min(f.width - 1, Math.max(0, px)), y: Math.min(f.height - 1, Math.max(0, py)) }
  }

  private async touch(phase: 'down' | 'move' | 'up', x: number, y: number): Promise<void> {
    if (phase !== 'down' && !this.finger) throw new CmdError('no-touch', `${phase} without a touch down`)
    const p = this.toPx(x, y, phase === 'down')
    const { inputs } = this.live()
    if (phase === 'down' && this.maybeHome) {
      this.maybeHome = false
      if (!/=resumed/.test(await inputs.call('stack'))) await inputs.call('resume')
    }
    this.finger = phase === 'up' ? null : p
    await inputs.call(`touch ${phase} ${p.x} ${p.y}`)
  }

  private async swipe(r: { x1: number; y1: number; x2: number; y2: number; ms: unknown }): Promise<void> {
    const ms = clamp(r.ms, 1, 5000, 300)
    const start = Date.now()
    await this.touch('down', r.x1, r.y1)
    for (let t = 0; t < 1; ) {
      await sleep(8)
      t = Math.min(1, (Date.now() - start) / ms)
      await this.touch('move', r.x1 + (r.x2 - r.x1) * t, r.y1 + (r.y2 - r.y1) * t)
    }
    await this.touch('up', r.x2, r.y2)
  }

  private async pinch(cx: number, cy: number, r1: number, r2: number, rawMs: unknown): Promise<void> {
    const { inputs, facts } = this.live()
    const c = this.toPx(cx, cy, true)
    const ms = Math.round(clamp(rawMs, 1, 5000, 400))
    // apksim takes the distance between the fingers and answers once the gesture is queued.
    await inputs.call(`pinch ${c.x} ${c.y} ${Math.round(2 * r1 * facts.scale)} ${Math.round(2 * r2 * facts.scale)} ${ms}`)
    await sleep(ms)
  }

  private async button(name: string): Promise<void> {
    const line = BUTTONS[name]
    if (!line) throw new CmdError('bad-request', `button: ${name} is not available on apksim (it has ${Object.keys(BUTTONS).join(', ')}).`)
    await this.live().inputs.call(line)
    this.maybeHome = name === 'back' || name === 'home'
  }

  private async key(r: Record<string, unknown>): Promise<void> {
    const line = keyLine(Number(r.usage), Array.isArray(r.mods) ? r.mods.map(String) : [])
    if (!line) throw new CmdError('bad-request', `key: usage 0x${Number(r.usage).toString(16)} has no Android key`)
    if (r.down === false) return // apksim presses and releases in one command
    await this.live().inputs.call(line)
    if (line === 'back') this.maybeHome = true
  }

  // ── screenshot / describe ──

  private async screenshot(id: unknown, r: Record<string, unknown>): Promise<void> {
    const { reads, facts } = this.live()
    const jpeg = r.format === 'jpeg'
    const png = await withTempFile('shot.png', async (file) => {
      await reads.call(`shot ${file}`)
      return fs.readFileSync(file)
    })
    const s = sharp()(png).resize(Math.max(1, Math.round(facts.width * clamp(r.scale, 0.05, 1, 1))))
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

  private async elements(): Promise<{ parsed: ParsedDump; screen: { width: number; height: number }; ms: number }> {
    const { reads, facts } = this.live()
    const t0 = Date.now()
    const screen = { width: facts.width / facts.scale, height: facts.height / facts.scale }
    const parsed = parseNodes(await reads.call('nodes tree'), facts.scale, screen)
    if (!parsed.flat.some((e) => e.label) && !/=resumed/.test(await reads.call('stack'))) {
      throw new CmdError('describe-failed', 'The app is behind the home screen. `--press recents` brings it back.')
    }
    return { parsed, screen, ms: Date.now() - t0 }
  }

  // ── boot ──

  /** With an APK, installs and starts it (replacing a run that is up); without one, starts the saved one again. */
  private boot = singleFlight(async (): Promise<Record<string, unknown>> => {
    const { apk, profile } = this.bootRequest
    if (profile && !validProfile(profile)) throw new CmdError('boot-failed', `Unknown screen ${profile}.`)
    const running = this.child !== null || runningApps().has(this.instance)
    if (running && !apk) return this.ready ? { alreadyRunning: true } : { booting: true }
    const found = apksimAvailability()
    if (!found.ok) throw new CmdError('boot-failed', `apksim cannot start. ${found.hint}`)
    if (!apk && !fs.existsSync(apkOf(this.instance))) throw new CmdError('boot-failed', `${this.instance} has no app yet. Choose an APK to run.`)
    // Copied before the old run stops, so an unreadable file leaves that one alone.
    const install = apk ? this.stage(apk) : null
    if (running) await this.stopApp()
    install?.()
    const saved = readSaved(this.instance)
    const next: Saved = { ...saved, ...(apk ? { name: path.basename(apk).replace(/\.apk$/i, '') } : {}), ...(profile ? { profile } : {}) }
    this.save(next)
    const args = launchArgs({ instance: this.instance, apk: apkOf(this.instance), profile: next.profile })
    log(`boot: apksim ${args.join(' ')}`)
    this.output = ''
    const child = spawn(found.cli, args, {
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      // No warm spare: 0.104.0 left a Flutter app on a blank screen in 11 of 12 starts through one, and in
      // none of 8 without. It costs about half a second.
      env: {
        ...process.env,
        APKSIM_OWNER: ownerOf(this.instance),
        APKSIM_STANDBY: '0',
        // A source build keeps runs and app data in its own folder: then nodeterm could not find the run, and
        // the app would be signed out.
        ...(chosenCli() ? { APKSIM_HOME: path.dirname(runRoot()) } : {})
      }
    })
    this.child = child
    const keep = (b: Buffer): void => {
      this.output = (this.output + b.toString('utf8')).slice(-OUTPUT_TAIL)
    }
    child.stdout?.on('data', keep)
    child.stderr?.on('data', keep)
    child.once('error', (e) => this.exited(child, e.message))
    child.once('close', (code) => this.exited(child, code ? startFailure(this.output) || `apksim ended (code ${code}).` : ''))
    this.setState('Booting')
    return { booting: true }
  })
  private bootRequest: { apk?: string; profile?: string } = {}

  private exited(child: ChildProcess, why: string): void {
    if (this.child !== child) return
    this.child = null
    this.lost()
    // After the state: a state change clears the sentence the node shows.
    if (!this.stopping && why) event('error', { code: 'boot-failed', message: why })
  }

  /**
   * apksim gets a copy: macOS can refuse it a file under ~/Documents that nodeterm may read, and Boot
   * must still work after the build folder is cleaned. On APFS the copy shares the original's blocks.
   */
  private stage(apk: string): () => void {
    const next = path.join(folderOf(this.instance), `next-${process.pid}.apk`)
    try {
      fs.mkdirSync(folderOf(this.instance), { recursive: true, mode: 0o700 })
      fs.copyFileSync(apk, next, fs.constants.COPYFILE_FICLONE)
      const fd = fs.openSync(next, 'r')
      const magic = Buffer.alloc(2)
      fs.readSync(fd, magic, 0, 2, 0)
      fs.closeSync(fd)
      if (magic.toString() !== 'PK') throw new Error('it is not an APK')
    } catch (e) {
      fs.rmSync(next, { force: true })
      throw new CmdError('boot-failed', `Could not read ${apk}: ${(e as Error).message}`)
    }
    return () => fs.renameSync(next, apkOf(this.instance))
  }

  /** Only ever an app nodeterm started: `runningApps` reads the owner. */
  private async stopApp(): Promise<void> {
    const child = this.child
    this.child = null // its exit is ours, not a failure to report
    const app = runningApps().get(this.instance)
    if (app) {
      await new Ctl(app.port, () => undefined).call('quit', 1500).catch(() => undefined)
      const gone = async (ms: number): Promise<boolean> => {
        for (const end = Date.now() + ms; Date.now() < end; await sleep(30)) if (!pidAlive(app.pid)) return true
        return !pidAlive(app.pid)
      }
      if (!(await gone(1500))) {
        for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
          try {
            process.kill(app.pid, signal)
          } catch {
            /* already gone */
          }
          if (await gone(700)) break
        }
      }
    } else child?.kill() // still starting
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
    const input = (fn: () => Promise<void>): void => {
      this.inputQueue = this.inputQueue.then(() => exec(fn))
    }
    const read = (fn: () => Promise<void>): void => {
      this.readQueue = this.readQueue.then(() => exec(fn))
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
        this.applyStream()
        return ok({ streaming: this.want.on, deviceReady: this.ready })
      case 'boot':
        return exec(async () => {
          this.bootRequest = {
            ...(typeof req.apk === 'string' ? { apk: req.apk } : {}),
            ...(typeof req.profile === 'string' ? { profile: req.profile } : {})
          }
          ok(await this.boot())
        })
      case 'touch':
        return input(async () => {
          const { phase } = req
          if (phase !== 'down' && phase !== 'move' && phase !== 'up') throw new CmdError('bad-request', 'touch: phase must be down, move or up')
          await this.touch(phase, num('x'), num('y'))
          done()
        })
      case 'tap':
        return input(async () => {
          await this.touch('down', num('x'), num('y'))
          await sleep(clamp(req.holdMs, 0, 5000, 40))
          await this.touch('up', num('x'), num('y'))
          done()
        })
      case 'swipe':
        return input(async () => {
          await this.swipe({ x1: num('x1'), y1: num('y1'), x2: num('x2'), y2: num('y2'), ms: req.ms })
          done()
        })
      case 'pinch':
        return input(async () => {
          await this.pinch(num('cx'), num('cy'), num('r1'), num('r2'), req.ms)
          done()
        })
      case 'button':
        return input(async () => {
          await this.button(String(req.name ?? ''))
          done()
        })
      case 'key':
        return input(async () => {
          num('usage')
          await this.key(req)
          done()
        })
      case 'notification':
        return input(async () => {
          await this.notification(req.op, req.key, req.index)
          done()
        })
      case 'close':
        // Ends the app and keeps the helper, so the node can start it again.
        return exec(async () => {
          await this.stopApp()
          done()
        })
      case 'text':
        return input(async () => {
          const text = String(req.text ?? '')
          if (!text) throw new CmdError('bad-request', 'text: empty')
          for (const line of textLines(text)) await this.live().inputs.call(line)
          ok({ typed: [...text].length, pasted: 0, ms: Date.now() - t0 })
        })
      case 'screenshot':
        return read(() => this.screenshot(id, req))
      case 'describe':
        return read(async () => {
          const { parsed, screen, ms } = await this.elements()
          // apksim types through the Mac's keyboard and shows none on the screen.
          ok({ ...(req.flat === false ? { tree: parsed.tree } : { elements: parsed.flat.map(stripChildren) }), count: parsed.flat.length, screen, keyboard: false, ms })
        })
      case 'describe-point':
        return read(async () => {
          const { parsed, ms } = await this.elements()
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
    // Closing a node must not end an app somebody else started (an agent's test run): only Shut down does.
    if (this.child || fs.existsSync(apkOf(this.instance))) await this.stopApp()
    else this.lost()
    releaseLock()
    process.stdout.write('', () => process.exit(code))
    setTimeout(() => process.exit(code), 300).unref()
  }
}

export function attachApksim(id: string): number | null {
  const fatal = (code: string, message: string, exit: number): number => {
    event('error', { code, message, fatal: true })
    return exit
  }
  const instance = instanceOf(id)
  if (!instance) return fatal('device-not-found', `${id} is not an apksim id (apksim:<name>).`, 4)
  if (!takeLock(`apksim-helper-${instance}`)) return fatal('already-attached', `Another nodeterm controller already drives ${instance}.`, 3)
  const c = new ApksimController(instance)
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
