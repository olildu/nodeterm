/**
 * The pure half of the droidsim controller: ids, the control-socket reply format, the
 * `android apksim` argv, key names and the `dump-views` JSON → element mapping. No I/O.
 *
 * droidsim is Google's Android-on-Mac runtime (a preview, in the Android CLI). Everything here was
 * MEASURED against droidsim 0.1.0-bazel, Android CLI 1.1.17205650; it is a preview, so every parser
 * tolerates missing fields.
 */
import { hidToKey } from './keys'
import type { ParsedDump, UiElement, UiFrame } from './uiautomator'

/** Same shape as `DROIDSIM_ID` in src/shared/sim.ts. The first character can never read as a flag. */
const DROIDSIM_ID = /^droidsim:([A-Za-z0-9][A-Za-z0-9._-]{0,99})$/

export const isDroidsimId = (id: string): boolean => id.startsWith('droidsim:')

export function instanceOf(id: string): string | null {
  return DROIDSIM_ID.exec(id)?.[1] ?? null
}

// ─── control socket ──────────────────────────────────────────────────────────────────────────

export type CtlReply = { ok: true; body: Buffer } | { ok: false; error: string }

/**
 * One request per connection: the client sends a line and half-closes, droidsim answers
 * `OK <length>\n<payload>` or `ERR <message>\n`. Null = not a complete reply.
 */
export function parseCtlReply(raw: Buffer): CtlReply | null {
  const nl = raw.indexOf(10)
  if (nl < 0) return null
  const head = raw.subarray(0, nl).toString('utf8')
  if (head.startsWith('ERR')) return { ok: false, error: head.slice(3).trim() || 'droidsim refused the request' }
  const m = /^OK (\d+)$/.exec(head)
  if (!m) return null
  const body = raw.subarray(nl + 1)
  return body.length >= Number(m[1]) ? { ok: true, body: body.subarray(0, Number(m[1])) } : null
}

/** The display size at the head of a `layers` reply, which is read on every poll. */
export function layersDisplay(json: string): { width: number; height: number } | null {
  const m = /"display":\{"width":(\d+),"height":(\d+)\}/.exec(json)
  return m ? { width: Number(m[1]), height: Number(m[2]) } : null
}

// ─── starting an instance ────────────────────────────────────────────────────────────────────

/** Built-in profiles worth offering; droidsim also takes a JSON file. */
const PROFILES: ReadonlySet<string> = new Set(['phone', 'phone-small', 'foldable', 'tablet'])

export function validProfile(p: string): boolean {
  return PROFILES.has(p) || (p.startsWith('/') && p.endsWith('.json'))
}

/** An Android package name, as read back from the instance's own package record. */
const PACKAGE = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/

/**
 * `--anr-timeout 0`: droidsim otherwise kills an app whose first frame is slow (a Flutter app at
 * 5 s). No `--timeout`: the run ends when nodeterm stops it.
 */
export type WindowState = 'live' | 'no-permission' | 'no-window' | 'hidden' | 'failed'

/** Why the picture is slow, for the node; '' while the window is copied live. */
export function slowNotice(state: WindowState | ''): string {
  switch (state) {
    case 'no-permission':
      return 'Slow picture: allow Screen Recording for nodeterm in System Settings to copy the app window live.'
    case 'no-window':
      return 'Slow picture: this app has no window to copy. Stop it and start it from nodeterm for a smooth one.'
    case 'hidden':
      return 'Slow picture: the app window is minimised or on another desktop.'
    case 'failed':
      return 'Slow picture: the app window could not be copied.'
    default:
      return ''
  }
}

/** The app's own process in `ps -o pid=,command=` output: the engine started with this launcher.conf. */
export function enginePid(ps: string, confFile: string): number | null {
  for (const line of ps.split('\n')) {
    const m = /^\s*(\d+)\s+(\S*\/apksim_engine) --config (.+)$/.exec(line)
    if (m && (m[3] === confFile || m[3].startsWith(`${confFile} `))) return Number(m[1])
  }
  return null
}

/**
 * With a window, because only a window can be copied live. `--fixed-size`: otherwise macOS tiling or a
 * drag resizes the app's display (a phone became 2625x1283).
 */
export function launchArgs(o: { instance: string; apk?: string; pkg?: string; profile?: string }): string[] {
  const what = o.apk ? [o.apk] : ['run', o.pkg ?? '']
  return ['apksim', '--', ...what, '--instance', o.instance, '--window', '--fixed-size', '--anr-timeout', '0', ...(o.profile ? ['--profile', o.profile] : [])]
}

export interface InstalledApp {
  pkg: string
  label: string
}

/** The instance's `data/system/packages.json`; the app installed last wins. */
export function parsePackages(json: string): InstalledApp | null {
  try {
    const list = (JSON.parse(json) as { packages?: unknown }).packages
    if (!Array.isArray(list)) return null
    for (const p of [...list].reverse() as Record<string, unknown>[]) {
      const pkg = p?.packageName
      if (typeof pkg !== 'string' || !PACKAGE.test(pkg)) continue
      return { pkg, label: typeof p.label === 'string' && p.label ? p.label : pkg }
    }
  } catch {
    /* not written yet, or a newer format */
  }
  return null
}

/** The device profile of the last run, so a restart keeps the screen size. */
export function parseProfileFile(conf: string): string | null {
  const f = /^sysprop = ro\.droidsim\.device\.profile_file=(\/.+\.json)$/m.exec(conf)?.[1]
  return f ?? null
}

/**
 * Why a run ended, from its output: a crash first, else the first `droidsim: …` line that is not the
 * start banner or an install success. droidsim writes a refused start (a wrong ABI, a bad APK) there.
 */
export function startFailure(output: string): string {
  const lines = output.split('\n').map((l) => l.trim())
  const crash = lines.find((l) => /^Fatal signal /.test(l)) ?? lines.find((l) => /FATAL EXCEPTION/.test(l))
  if (crash) {
    const cause = lines[lines.indexOf(crash) + 1] ?? ''
    const what = /^Fatal signal \d+ \((\w+)\)/.exec(crash)?.[1] ?? cause.replace(/^.*AndroidRuntime: /, '')
    return `The app crashed${what ? ` (${what.slice(0, 160)})` : ''}. droidsim cannot run every app; try an Android emulator.`
  }
  const own = lines
    .filter((l) => l.startsWith('droidsim:') && !/: profile |: installed in instance /.test(l))
    .map((l) => l.slice('droidsim:'.length).trim())
  const pick = own[0] ?? lines.filter((l) => /INSTALL_FAILED|^error/i.test(l)).pop() ?? ''
  const text = pick.slice(0, 260)
  return /VERSION_DOWNGRADE/.test(pick) ? `${text} Use another instance name to keep both versions.` : text
}

// ─── keys ────────────────────────────────────────────────────────────────────────────────────

/** HID usage → the key names `input key` takes. */
const NAMED: Record<number, string> = {
  0x28: 'ENTER', 0x29: 'ESCAPE', 0x2a: 'DEL', 0x2b: 'TAB', 0x2c: 'SPACE', 0x49: 'INSERT', 0x4a: 'MOVE_HOME', 0x4b: 'PAGE_UP',
  0x4c: 'FORWARD_DEL', 0x4d: 'MOVE_END', 0x4e: 'PAGE_DOWN', 0x4f: 'DPAD_RIGHT', 0x50: 'DPAD_LEFT', 0x51: 'DPAD_DOWN', 0x52: 'DPAD_UP'
}
const MODS: Record<string, string> = { shift: 'SHIFT', ctrl: 'CTRL', alt: 'ALT', cmd: 'META' }

/**
 * A HID key as droidsim takes it: a key spec, or the character itself. Digits must go as text
 * because droidsim reads a bare number as a KEYCODE (`key 7` presses "0").
 */
export function keyFor(usage: number, mods: string[]): { spec: string } | { text: string } | null {
  const held = mods.filter((m) => MODS[m])
  const prefix = held.map((m) => `${MODS[m]}+`).join('')
  if (NAMED[usage]) return { spec: prefix + NAMED[usage] }
  const ch = hidToKey(usage, held.includes('shift'))
  if (!ch) return null
  if (/^F\d+$/.test(ch)) return { spec: prefix + ch }
  if (ch.length !== 1) return null
  const onlyShift = held.every((m) => m === 'shift')
  if (onlyShift) return { text: ch }
  const base = hidToKey(usage, false) ?? ''
  if (/^[a-z]$/.test(base)) return { spec: prefix + base.toUpperCase() }
  if (/^\d$/.test(base)) return { spec: prefix + String(7 + Number(base)) }
  return null
}

export const BUTTONS: Record<string, string> = { back: 'back', volup: 'input key VOLUME_UP', voldown: 'input key VOLUME_DOWN' }

// ─── dump-views → elements ───────────────────────────────────────────────────────────────────

interface RawView {
  class?: unknown
  resourceId?: unknown
  bounds?: unknown
  text?: unknown
  desc?: unknown
  hint?: unknown
  shown?: unknown
  enabled?: unknown
  clickable?: unknown
  focused?: unknown
  checked?: unknown
  children?: unknown
}

interface RawWindow {
  type?: unknown
  focused?: unknown
  root?: unknown
}

const round2 = (v: number): number => Math.round(v * 100) / 100
const str = (v: unknown): string => (typeof v === 'string' ? v : '')

/** A release build renames app classes (`P3.a`), so an unreadable name falls back to what the view does. */
function roleOf(cls: string, clickable: boolean, hasText: boolean): string {
  const short = cls.slice(cls.lastIndexOf('.') + 1)
  if (/EditText$|AutoCompleteTextView$/.test(short)) return 'TextField'
  const container = /^(View|ViewGroup|DecorView)$|Layout$/.test(short)
  if (container || short.length < 4) return clickable ? 'Button' : hasText ? 'TextView' : 'Element'
  return short
}

/**
 * The focused window plus the popups an activity owns (types 1000–1999). A window behind a dialog is
 * left out, as `uiautomator` does, so an agent never taps something the dialog covers.
 */
function visibleWindows(all: RawWindow[]): RawWindow[] {
  const focused = all.find((w) => w.focused === true) ?? all[all.length - 1]
  if (!focused) return []
  const sub = (w: RawWindow): boolean => typeof w.type === 'number' && w.type >= 1000 && w.type < 2000
  return sub(focused) ? [focused] : [focused, ...all.filter((w) => w !== focused && sub(w))]
}

/**
 * Release builds rename Flutter's view class (`dp` in one measured app), so a name is not enough: one
 * childless view of the app's own class that fills the screen counts as self-drawn too.
 */
const FRAMEWORK_VIEW = /^(android|androidx|com\.android|com\.google\.android)\./

/** True for the view classes an app that draws itself (Flutter, games) is known to use. */
export const isSelfDrawn = (cls: string): boolean => /(^|\.)Flutter(Surface|Texture|Image)?View$|(^|\.)UnityPlayer/.test(cls)

export function parseViews(
  json: string,
  scale: number,
  screen: { width: number; height: number }
): ParsedDump & { selfDrawn: boolean } {
  const flat: UiElement[] = []
  let selfDrawn = false
  const s = scale > 0 ? scale : 1
  const full: UiFrame = { x: 0, y: 0, width: screen.width, height: screen.height }
  const root: UiElement = {
    label: '', identifier: '', role: 'Application', value: '', enabled: true, clickable: false,
    frame: full, depth: 0, offscreen: false, clipped: false, children: []
  }
  const walk = (raw: unknown, parent: UiElement, depth: number): void => {
    if (!raw || typeof raw !== 'object' || depth > 200) return
    const v = raw as RawView
    if (v.shown === false) return
    const b = Array.isArray(v.bounds) && v.bounds.length === 4 && v.bounds.every((n) => typeof n === 'number') ? (v.bounds as number[]) : [0, 0, 0, 0]
    const frame: UiFrame = {
      x: round2(b[0] / s), y: round2(b[1] / s), width: round2(Math.max(0, b[2] - b[0]) / s), height: round2(Math.max(0, b[3] - b[1]) / s)
    }
    const cls = str(v.class)
    const leaf = !Array.isArray(v.children) || v.children.length === 0
    const fills = frame.width * frame.height >= 0.9 * screen.width * screen.height
    if (isSelfDrawn(cls) || (leaf && fills && !FRAMEWORK_VIEW.test(cls))) selfDrawn = true
    const text = str(v.text)
    const desc = str(v.desc)
    const clickable = v.clickable === true
    const role = roleOf(cls, clickable, !!text)
    const field = role === 'TextField'
    const identifier = str(v.resourceId)
    // The dump does not say which field is a password, so go by its name and never report that text.
    const secret = field && /pass(word|code)?|pwd|secret|\bpin\b/i.test(`${identifier} ${desc} ${str(v.hint)}`)
    const clip = parent.visibleFrame ?? parent.frame
    const x1 = Math.max(frame.x, clip.x, 0)
    const y1 = Math.max(frame.y, clip.y, 0)
    const x2 = Math.min(frame.x + frame.width, clip.x + clip.width, screen.width)
    const y2 = Math.min(frame.y + frame.height, clip.y + clip.height, screen.height)
    const offscreen = !(x2 > x1 && y2 > y1)
    const el: UiElement = {
      label: field ? desc || str(v.hint) : desc || text,
      identifier,
      role,
      value: secret ? '' : field ? text : desc && text ? text : '',
      enabled: v.enabled !== false,
      clickable,
      ...(typeof v.checked === 'boolean' ? { checked: v.checked } : {}),
      ...(v.focused === true ? { focused: true } : {}),
      ...(secret ? { password: true } : {}),
      frame,
      depth,
      offscreen,
      // Points are rounded, so a view flush with the screen edge can overshoot it by 0.01.
      clipped:
        !offscreen &&
        (x1 > frame.x + 0.1 || y1 > frame.y + 0.1 || x2 < frame.x + frame.width - 0.1 || y2 < frame.y + frame.height - 0.1),
      ...(offscreen
        ? {}
        : {
            visibleFrame: { x: round2(x1), y: round2(y1), width: round2(x2 - x1), height: round2(y2 - y1) },
            center: { x: round2((x1 + x2) / 2), y: round2((y1 + y2) / 2) }
          })
    }
    flat.push(el)
    ;(parent.children ??= []).push(el)
    if (Array.isArray(v.children)) for (const c of v.children) walk(c, el, depth + 1)
  }
  const windows = (JSON.parse(json) as { windows?: unknown }).windows
  for (const w of visibleWindows(Array.isArray(windows) ? (windows as RawWindow[]) : [])) walk(w.root, root, 0)
  return { tree: flat.length ? root : null, flat, selfDrawn }
}
