/**
 * What both controllers in this helper share: the stdio framing of native/sim-helper/PROTOCOL.md,
 * nodeterm's `sharp`, and the one-controller-per-device lock. `main.ts` drives an AVD over gRPC and
 * adb; `droidsim.ts` drives a droidsim instance over its control socket.
 */
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { pidAlive } from './sdk'

// ─── output framing ──────────────────────────────────────────────────────────────────────────

export const MSG_FRAME = 1
export const MSG_JSON = 2
export const MSG_IMAGE = 3

export function writeMsg(type: number, payload: Buffer): boolean {
  const head = Buffer.alloc(5)
  head.writeUInt32BE(payload.length + 1, 0)
  head[4] = type
  return process.stdout.write(Buffer.concat([head, payload]))
}

export function sendJson(obj: Record<string, unknown>): void {
  writeMsg(MSG_JSON, Buffer.from(JSON.stringify(obj), 'utf8'))
}

export const event = (name: string, body: Record<string, unknown> = {}): void => sendJson({ event: name, ...body })
export const log = (...a: unknown[]): void => {
  process.stderr.write(`[android-helper] ${a.map(String).join(' ')}\n`)
}
export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

export class CmdError extends Error {
  constructor(
    readonly code: string,
    message: string
  ) {
    super(message)
  }
}

// ─── sharp (nodeterm's own copy) ─────────────────────────────────────────────────────────────

interface SharpOut {
  toBuffer(): Promise<Buffer>
  toBuffer(o: { resolveWithObject: true }): Promise<{ data: Buffer; info: { width: number; height: number } }>
}
interface SharpImage {
  resize(width: number): SharpImage
  flatten(o: { background: string }): SharpImage
  jpeg(o: Record<string, unknown>): SharpOut
  png(o?: Record<string, unknown>): SharpOut
}
type SharpFn = (input: Buffer, opts?: Record<string, unknown>) => SharpImage

let sharpFn: SharpFn | null = null
export function sharp(): SharpFn {
  if (sharpFn) return sharpFn
  // Packaged: the main process tells us where the app's node_modules are (inside app.asar, with
  // sharp unpacked). Dev: plain resolution from resources/bin finds the repo's node_modules.
  const from = process.env.NODETERM_REQUIRE_FROM
  const req = createRequire(from && fs.existsSync(path.dirname(from)) ? from : __filename)
  sharpFn = req('sharp') as SharpFn
  return sharpFn
}

// ─── small shared helpers ────────────────────────────────────────────────────────────────────

export const clamp = (v: unknown, lo: number, hi: number, d: number): number =>
  typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d

// ─── lock: one controller per device ────────────────────────────────────────────────────────────

let lockPath = ''
export function releaseLock(): void {
  if (!lockPath) return
  try {
    const held = Number(fs.readFileSync(lockPath, 'utf8'))
    if (held === process.pid) fs.rmSync(lockPath, { force: true })
  } catch {
    /* gone */
  }
  lockPath = ''
}

export function takeLock(name: string): boolean {
  const p = path.join(os.tmpdir(), `nodeterm-${name}.lock`)
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.writeFileSync(p, String(process.pid), { flag: 'wx', mode: 0o600 })
      lockPath = p
      return true
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
      const holder = Number(fs.readFileSync(p, 'utf8').trim())
      if (Number.isInteger(holder) && holder > 0 && holder !== process.pid && pidAlive(holder)) return false
      fs.rmSync(p, { force: true }) // stale: its owner is gone
    }
  }
  return false
}
