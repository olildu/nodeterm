/**
 * The pure half of the apksim controller: ids, the launch argv, the frame stream's wire format, key
 * names and the `nodes tree` → element mapping. No I/O.
 *
 * apksim (https://apksim.dev, open source) runs one Android app as a Mac process. Everything here was
 * MEASURED against apksim 0.104.0.
 */
import { createHash } from 'node:crypto'
import { hidToKey } from './keys'
import { addElement, rootElement, type ParsedDump, type UiElement } from './uiautomator'

/** Same shape as `APKSIM_ID` in src/shared/sim.ts. The first character can never read as a flag. */
const APKSIM_ID = /^apksim:([A-Za-z0-9][A-Za-z0-9._-]{0,99})$/

export const isApksimId = (id: string): boolean => id.startsWith('apksim:')

export function instanceOf(id: string): string | null {
  return APKSIM_ID.exec(id)?.[1] ?? null
}

// ─── starting an app ─────────────────────────────────────────────────────────────────────────

/** Written into the running app's `launch.info`, which is how a later helper finds it again. */
export const ownerOf = (instance: string): string => `nodeterm:${instance}`

/** apksim's name for the app's data folder: at most 16 of `[a-z0-9]`, so the instance name is hashed. */
export const dataSlot = (instance: string): string => `nt${createHash('sha256').update(instance).digest('hex').slice(0, 12)}`

/** A device name apksim knows, or a size in dp (`411x891@2`) or in pixels (`1200x1920px@320dpi`). */
export const validProfile = (p: string): boolean => /^[a-z][a-z0-9-]{1,40}$|^\d{2,5}x\d{2,5}(@\d(\.\d+)?|px@\d{2,3}dpi)?$/.test(p)

/**
 * `--no-autofill`: never the owner's saved sign-ins. `--anr-timeout 30`: the default ends an app whose
 * main thread is busy for 5 s, which a debug build does on its own.
 */
export function launchArgs(o: { instance: string; apk: string; profile?: string }): string[] {
  return [
    '--headless', '--control', 'auto', '--no-autofill', '--anr-timeout', '30', '--data-slots', dataSlot(o.instance),
    ...(o.profile ? ['--device', o.profile] : []),
    o.apk
  ]
}

/** `launch.info`: `key=value` lines. */
export function parseLaunchInfo(text: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const line of text.split('\n')) {
    const eq = line.indexOf('=')
    if (eq > 0) out[line.slice(0, eq)] = line.slice(eq + 1)
  }
  return out
}

/** Why a run ended, in apksim's own words: its `exit` line, else the last thing it said about an option. */
export function startFailure(output: string): string {
  const own = output.split('\n').filter((l) => l.startsWith('[apksim] ')).map((l) => l.slice('[apksim] '.length).trim())
  const exit = own.map((l) => /^exit \d+: (.+)$/.exec(l)?.[1]).filter((l): l is string => !!l).pop()
  const said = exit ?? own.filter((l) => /^--|error|cannot|refused|not supported/i.test(l)).pop() ?? ''
  return said.replace(/^the launch failed: /, '').replace(/^java\.[\w.]+Exception: /, '').slice(0, 260)
}

/** `device` answers `phone 411x891 dp (822x1782 px); presets: …`. */
export function parseDevice(reply: string): { width: number; height: number; scale: number } | null {
  const m = /(\d+)x(\d+) dp (?:@[\d.]+ )?\((\d+)x(\d+) px\)/.exec(reply)
  if (!m) return null
  const [dw, dh, width, height] = m.slice(1).map(Number)
  if (!dw || !dh || !width || !height) return null
  // dp are rounded; the longer side gives the closer ratio, and real densities are multiples of 1/160.
  const ratio = dh >= dw ? height / dh : width / dw
  return { width, height, scale: Math.round(ratio * 160) / 160 }
}

export interface AppNotification {
  key: string
  title: string
  text: string
  /** When it was posted or last updated, on the app's own clock. */
  posted: number
  /** A foreground service's or a progress row: it is updated in place, so an update is no news. */
  ongoing: boolean
}

/** `notifications shell`: base64 of a JSON list, newest first. The pictures in it are left out. */
export function parseNotifications(reply: string): AppNotification[] | null {
  let raw: unknown
  try {
    raw = JSON.parse(Buffer.from(reply, 'base64').toString('utf8'))
  } catch {
    return null
  }
  if (!Array.isArray(raw)) return null
  const str = (v: unknown, max: number): string => (typeof v === 'string' ? v.slice(0, max) : '')
  return raw.slice(0, 20).flatMap((r: Record<string, unknown> | null) => {
    const key = str(r?.key, 400)
    if (!r || !key) return []
    return [{
      key, title: str(r.title, 200), text: str(r.text, 400), posted: Number(r.posted) || 0, ongoing: r.ongoing === true
    }]
  })
}

/** A key goes into a control command, which is split at spaces and ends at a newline. */
export const sendableKey = (key: string): boolean => /^\S{1,400}$/.test(key)

/** Replies are one line; these are the ones that say no. */
export const isRefusal = (reply: string): boolean => /^(error:|unknown |usage:|not found)/i.test(reply)

// ─── the frame stream ────────────────────────────────────────────────────────────────────────

export interface StreamFrame {
  /** The picture's own size. */
  width: number
  height: number
  /** The display's size in pixels (larger than the picture when it was scaled down for us). */
  deviceWidth: number
  deviceHeight: number
  /** When the app presented it, epoch µs. */
  micros: bigint
  jpeg: Buffer
}

/** Far above any real frame; a length past it means the stream is not what we think it is. */
const FRAME_MAX = 64 * 1024 * 1024
const FRAME_HEAD = 20

/**
 * `stream QUALITY bars` answers `ok stream\n`, then frames: u32 length, u32 width, u32 height, u64 µs,
 * u32 encode µs, JPEG. A scaled frame carries the display's size in the upper 16 bits of the two sizes.
 */
export class FrameParser {
  private parts: Buffer[] = []
  private size = 0
  private greeted = false

  push(chunk: Buffer): StreamFrame[] {
    this.parts.push(chunk)
    this.size += chunk.length
    const out: StreamFrame[] = []
    for (;;) {
      if (!this.greeted) {
        const all = this.join()
        const nl = all.indexOf(10)
        if (nl < 0) return out
        const line = all.subarray(0, nl).toString('utf8')
        if (!line.startsWith('ok stream')) throw new Error(line.slice(0, 200) || 'apksim refused the stream')
        this.greeted = true
        this.take(nl + 1)
      }
      if (this.size < 4) return out
      if (this.parts[0].length < 4) this.join()
      const len = this.parts[0].readUInt32BE(0)
      if (len < FRAME_HEAD || len > FRAME_MAX) throw new Error(`apksim sent an unreadable frame (${len} bytes)`)
      if (this.size < 4 + len) return out
      const f = this.join().subarray(4, 4 + len)
      const w = f.readUInt32BE(0)
      const h = f.readUInt32BE(4)
      out.push({
        width: w & 0xffff,
        height: h & 0xffff,
        deviceWidth: w >>> 16 || w & 0xffff,
        deviceHeight: h >>> 16 || h & 0xffff,
        micros: f.readBigUInt64BE(8),
        jpeg: f.subarray(FRAME_HEAD)
      })
      this.take(4 + len)
    }
  }

  private join(): Buffer {
    if (this.parts.length > 1) this.parts = [Buffer.concat(this.parts, this.size)]
    return this.parts[0] ?? Buffer.alloc(0)
  }

  private take(n: number): void {
    const rest = this.join().subarray(n)
    this.parts = rest.length ? [rest] : []
    this.size = rest.length
  }
}

// ─── keys ────────────────────────────────────────────────────────────────────────────────────

/** HID usage → Android key names. */
const NAMED: Record<number, string> = {
  0x28: 'ENTER', 0x29: 'ESCAPE', 0x2a: 'DEL', 0x2b: 'TAB', 0x2c: 'SPACE', 0x49: 'INSERT', 0x4a: 'MOVE_HOME', 0x4b: 'PAGE_UP',
  0x4c: 'FORWARD_DEL', 0x4d: 'MOVE_END', 0x4e: 'PAGE_DOWN', 0x4f: 'DPAD_RIGHT', 0x50: 'DPAD_LEFT', 0x51: 'DPAD_DOWN', 0x52: 'DPAD_UP'
}
/** Cmd is Ctrl here, as in apksim's own window: Android's select-all, copy and paste are on Ctrl. */
const MODS: Record<string, string> = { shift: 'shift', ctrl: 'ctrl', alt: 'alt', cmd: 'ctrl' }

const typed = (text: string): string => `type64 ${Buffer.from(text, 'utf8').toString('base64')}`

/** A HID key as a control command, or null when Android has no such key. */
export function keyLine(usage: number, mods: string[]): string | null {
  const held = [...new Set(mods.map((m) => MODS[m]).filter(Boolean))]
  const press = (name: string): string => ['key', name, '1', ...held].join(' ')
  // Escape is Back on a phone, as in apksim's own window.
  if (NAMED[usage]) return usage === 0x29 ? 'back' : press(NAMED[usage])
  const ch = hidToKey(usage, held.includes('shift'))
  if (!ch) return null
  if (/^F\d+$/.test(ch)) return press(ch)
  if (ch.length !== 1) return null
  if (held.every((m) => m === 'shift')) return typed(ch)
  const base = hidToKey(usage, false) ?? ''
  return /^[a-z0-9]$/.test(base) ? press(base.toUpperCase()) : null
}

/** Text as commands. Never through the clipboard; apksim logs its length, not the text. */
export function textLines(text: string): string[] {
  return text
    .split(/(\r\n|\n|\t)/)
    .filter((p) => p !== '')
    .map((p) => (p === '\t' ? 'key TAB' : /^\r?\n$/.test(p) ? 'key ENTER' : typed(p)))
}

/** `recents` brings the app back from the home screen: it is the only app there is. */
export const BUTTONS: Record<string, string> = {
  back: 'back', home: 'home', recents: 'resume', volup: 'key VOLUME_UP', voldown: 'key VOLUME_DOWN'
}

// ─── `nodes tree` → elements ─────────────────────────────────────────────────────────────────

/**
 * Records split by U+001E: depth, class, id, flags, `l,t,r,b` in pixels, text, description, hint. Flags:
 * c clickable, k checkable, K checked, s scrollable, p password, d disabled, v visible. apksim turns
 * accessibility on for the question, so a Flutter app's labels are there too, in release builds as well.
 */
export function parseNodes(reply: string, scale: number, screen: { width: number; height: number }): ParsedDump {
  const root = rootElement(screen)
  const flat: UiElement[] = []
  const stack: UiElement[] = [root]
  for (const record of reply.split('\u001e')) {
    const [depth, cls, id, flags = '', bounds = '', text = '', desc = '', hint = ''] = record.split('\t')
    const d = Number(depth)
    if (!cls || !Number.isInteger(d) || d < 0) continue
    stack.length = Math.min(stack.length, d + 1)
    const [l, t, r, b] = bounds.split(',')
    const yes = (f: string): string => String(flags.includes(f))
    const el = addElement(
      {
        class: cls, 'resource-id': id, bounds: `[${l},${t}][${r},${b}]`, text, 'content-desc': desc, hint,
        clickable: yes('c'), checkable: yes('k'), checked: yes('K'), scrollable: yes('s'), password: yes('p'),
        enabled: String(!flags.includes('d'))
      },
      stack,
      flat,
      scale,
      screen
    )
    if (!flags.includes('v')) {
      el.offscreen = true
      el.clipped = false
      delete el.visibleFrame
      delete el.center
    }
    el.children = []
    stack.push(el)
  }
  return { tree: flat.length ? root : null, flat }
}
